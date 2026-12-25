import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Principal } from '../../src/server/auth/gate'
import { hashPassword } from '../../src/server/auth/password'
import {
  activeConnectionId,
  ConnectionDecryptionError,
  ConnectionNotFoundError,
  connectionForEdit,
  createConnection,
  DuplicateConnectionError,
  deleteConnection,
  parseConnectionInput,
  resolveConnectionUrls,
  setActiveConnection,
  updateConnection,
} from '../../src/server/connections/repository'
import type { CheckReport } from '../../src/server/dbos/check'
import {
  supportedSchemaVersions,
  unsupportedSchemaVersionMessage,
} from '../../src/server/dbos/window'
import { createDbosDatabase, type DbosDatabase, type TestRole } from './dbos'
import { createDatabase, query, type TestDatabase } from './postgres'
import { otherEncryptionKey, startServer } from './server'

const firstUnsupported = supportedSchemaVersions.max + 1
const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const operatorPassword = 'operator-password-123'
const dbPassword = 'Zq9-never-print-this-db-password'
const readPassword = 'Rd7-never-print-this-read-password'
let writeUrl = ''
let readUrl = ''
let roles: { read: TestRole; both: TestRole; other: TestRole }
const secrets: string[] = [dbPassword, readPassword]

const passed: CheckReport = {
  ok: true,
  failures: [],
  schemaVersion: 132,
  postgresVersions: [],
  checkedAt: '2026-11-20T00:00:00.000Z',
}

function masked(role: TestRole): string {
  return role.url.replace(role.password, '••••••••')
}

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>

let database: TestDatabase
let dbos: DbosDatabase
let server: Server
const seen: string[] = []

async function seedUser(username: string, password: string, role: string) {
  const client = new pg.Client({ connectionString: database.url })
  await client.connect()
  try {
    await client.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
      username,
      await hashPassword(password),
      role,
    ])
  } finally {
    await client.end()
  }
}

async function signIn(baseUrl: string, username: string, password: string): Promise<Signed> {
  const csrf = await fetch(`${baseUrl}/api/auth/csrf`)
  const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, cookie: loginCookie },
    body: JSON.stringify({ username, password }),
  })
  expect(response.status).toBe(200)
  const cookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const body = (await response.json()) as { csrfToken: string }
  return { cookie, csrfToken: body.csrfToken }
}

async function call(
  baseUrl: string,
  who: Signed,
  method: string,
  path: string,
  body?: unknown,
  accept = 'application/json',
) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      cookie: who.cookie,
      accept,
      'x-csrf-token': who.csrfToken,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
  const text = await response.text()
  seen.push(text)
  let json: Record<string, unknown> | undefined
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, text, json }
}

type Listed = { id: string; name: string }

function connectionsOf(response: { json: Record<string, unknown> | undefined }): Listed[] {
  const connections = response.json?.connections
  if (!Array.isArray(connections)) {
    throw new Error('the response has no connections list')
  }
  return connections
}

let admin: Signed
let viewer: Signed
let operator: Signed

beforeAll(async () => {
  database = await createDatabase()
  dbos = await createDbosDatabase(132)
  roles = {
    read: await dbos.makeRole('read'),
    both: await dbos.makeRole('both'),
    other: await dbos.makeRole('both'),
  }
  readUrl = roles.read.url
  writeUrl = roles.both.url
  secrets.push(roles.read.password, roles.both.password, roles.other.password)
  server = await startServer({
    PHAROS_STORE_URL: database.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
  })
  await seedUser('vera', viewerPassword, 'viewer')
  await seedUser('otto', operatorPassword, 'operator')
  admin = await signIn(server.baseUrl, 'admin', adminPassword)
  viewer = await signIn(server.baseUrl, 'vera', viewerPassword)
  operator = await signIn(server.baseUrl, 'otto', operatorPassword)
})

afterAll(async () => {
  await server?.stop()
  await database?.drop()
  await dbos?.drop()
})

describe('adding a connection', () => {
  it('stores a connection with a read-only and a write url and lists it by name only', async () => {
    const created = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'orders',
      readUrl,
      writeUrl,
    })
    expect(created.status).toBe(201)
    expect(created.json).toMatchObject({
      name: 'orders',
      usesOneUrl: false,
      status: 'passed',
      schemaVersion: 132,
    })
    const list = await call(server.baseUrl, admin, 'GET', '/api/connections')
    expect(list.json?.connections).toEqual([
      expect.objectContaining({ name: 'orders', usesOneUrl: false, status: 'passed' }),
    ])
  })

  it('refuses a duplicate name, ignoring case', async () => {
    const duplicate = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'ORDERS',
      writeUrl,
    })
    expect(duplicate.status).toBe(409)
    expect(duplicate.json?.error).toBe('duplicate_name')
    const rows = await query<{ n: string }>(
      database.url,
      'SELECT count(*)::text AS n FROM connections',
    )
    expect(rows[0]?.n).toBe('1')
  })

  it('uses one url for reads and writes when only a write url is given, and says so', async () => {
    const created = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'billing',
      writeUrl,
    })
    expect(created.status).toBe(201)
    expect(created.json).toMatchObject({ name: 'billing', usesOneUrl: true })
    const detail = await call(server.baseUrl, admin, 'GET', `/api/connections/${created.json?.id}`)
    expect(detail.json).toMatchObject({ usesOneUrl: true, readUrlMasked: null })
  })

  it.each([
    [{ writeUrl }, /name is required/],
    [{ name: 'x' }, /write url is required/],
    [{ name: 'x', writeUrl: `mysql://u:${dbPassword}@h/db` }, /postgres:\/\//],
    [{ name: 'x', writeUrl, readUrl: `not a url ${readPassword}` }, /postgres:\/\//],
    [{ name: 'n'.repeat(65), writeUrl }, /at most 64/],
  ])('refuses invalid input %#', async (body, message) => {
    const refused = await call(server.baseUrl, admin, 'POST', '/api/connections', body)
    expect(refused.status).toBe(400)
    expect(String(refused.json?.message)).toMatch(message)
  })
})

describe('protecting the connection strings', () => {
  it('stores nothing readable: the columns hold only authenticated ciphertext', async () => {
    const rows = await query<{ read_url_encrypted: string | null; write_url_encrypted: string }>(
      database.url,
      "SELECT read_url_encrypted, write_url_encrypted FROM connections WHERE name = 'orders'",
    )
    const row = rows[0]
    expect(row?.write_url_encrypted).toMatch(/^v1\./)
    expect(row?.read_url_encrypted).toMatch(/^v1\./)
    for (const secret of secrets) {
      expect(`${row?.write_url_encrypted}${row?.read_url_encrypted}`).not.toContain(secret)
      expect(`${row?.write_url_encrypted}${row?.read_url_encrypted}`).not.toContain('pharos_t_')
    }
  })

  it('uses a different ciphertext for the same url in two connections', async () => {
    const rows = await query<{ write_url_encrypted: string }>(
      database.url,
      'SELECT write_url_encrypted FROM connections ORDER BY id',
    )
    expect(new Set(rows.map((row) => row.write_url_encrypted)).size).toBe(rows.length)
  })

  it('shows the stored strings masked when editing', async () => {
    const list = await call(server.baseUrl, admin, 'GET', '/api/connections')
    const orders = connectionsOf(list).find((c) => c.name === 'orders')
    const detail = await call(server.baseUrl, admin, 'GET', `/api/connections/${orders?.id}`)
    expect(detail.status).toBe(200)
    expect(detail.json).toMatchObject({
      name: 'orders',
      readUrlMasked: masked(roles.read),
      writeUrlMasked: masked(roles.both),
    })
  })

  it('never lets a password into the connection page, a refusal or the server log', async () => {
    const page = await call(server.baseUrl, admin, 'GET', '/connections', undefined, 'text/html')
    expect(page.status).toBe(200)
    expect(page.text).toContain('orders')
    await call(server.baseUrl, viewer, 'GET', '/api/connections')
    await call(server.baseUrl, admin, 'GET', '/api/connections/999999')
    await call(server.baseUrl, admin, 'PUT', '/api/connections/1', { writeUrl: 'nope' })
    const everything = [...seen, server.output()].join('\n')
    for (const secret of secrets) {
      expect(everything).not.toContain(secret)
    }
  })
})

describe('who may change connections', () => {
  it.each([
    ['viewer', () => viewer],
    ['operator', () => operator],
  ])('refuses a %s on every change and on the stored strings', async (_role, who) => {
    const before = await query<{ n: string }>(
      database.url,
      'SELECT count(*)::text AS n FROM connections',
    )
    const attempts = [
      await call(server.baseUrl, who(), 'POST', '/api/connections', { name: 'sneaky', writeUrl }),
      await call(server.baseUrl, who(), 'PUT', '/api/connections/1', { name: 'sneaky' }),
      await call(server.baseUrl, who(), 'DELETE', '/api/connections/1'),
      await call(server.baseUrl, who(), 'GET', '/api/connections/1'),
      await call(server.baseUrl, who(), 'GET', '/connections', undefined, 'text/html'),
    ]
    expect(attempts.map((a) => a.status)).toEqual([403, 403, 403, 403, 403])
    const after = await query<{ n: string }>(
      database.url,
      'SELECT count(*)::text AS n FROM connections',
    )
    expect(after).toEqual(before)
    const names = await query<{ name: string }>(
      database.url,
      'SELECT name FROM connections ORDER BY id',
    )
    expect(names.map((r) => r.name)).not.toContain('sneaky')
  })

  it('lets a viewer list the connections by name', async () => {
    const list = await call(server.baseUrl, viewer, 'GET', '/api/connections')
    expect(list.status).toBe(200)
    expect(connectionsOf(list).map((c) => c.name)).toEqual(['billing', 'orders'])
  })
})

describe('editing and deleting', () => {
  it('replaces one string, keeps the other, renames and can drop the read-only url', async () => {
    const created = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'edit-me',
      readUrl,
      writeUrl,
    })
    const id = String(created.json?.id)

    const replaced = await call(server.baseUrl, admin, 'PUT', `/api/connections/${id}`, {
      name: 'edited',
      writeUrl: roles.other.url,
    })
    expect(replaced.status).toBe(200)
    let detail = await call(server.baseUrl, admin, 'GET', `/api/connections/${id}`)
    expect(detail.json).toMatchObject({
      name: 'edited',
      readUrlMasked: masked(roles.read),
      writeUrlMasked: masked(roles.other),
    })

    const dropped = await call(server.baseUrl, admin, 'PUT', `/api/connections/${id}`, {
      removeReadUrl: true,
    })
    expect(dropped.json).toMatchObject({ name: 'edited', usesOneUrl: true })
    detail = await call(server.baseUrl, admin, 'GET', `/api/connections/${id}`)
    expect(detail.json).toMatchObject({ readUrlMasked: null })
  })

  it('refuses to rename a connection onto another name', async () => {
    const list = await call(server.baseUrl, admin, 'GET', '/api/connections')
    const edited = connectionsOf(list).find((c) => c.name === 'edited')
    const clash = await call(server.baseUrl, admin, 'PUT', `/api/connections/${edited?.id}`, {
      name: 'Orders',
    })
    expect(clash.status).toBe(409)
  })

  it('deletes a connection and answers 404 afterwards', async () => {
    const created = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'doomed',
      writeUrl,
    })
    const id = String(created.json?.id)
    const deleted = await call(server.baseUrl, admin, 'DELETE', `/api/connections/${id}`)
    expect(deleted.status).toBe(200)
    expect(deleted.json).toEqual({ name: 'doomed' })
    expect((await call(server.baseUrl, admin, 'GET', `/api/connections/${id}`)).status).toBe(404)
    expect((await call(server.baseUrl, admin, 'DELETE', `/api/connections/${id}`)).status).toBe(404)
  })
})

describe('the active connection', () => {
  it('is none until a user chooses', async () => {
    await query(database.url, 'DELETE FROM active_connections')
    const fresh = await signIn(server.baseUrl, 'otto', operatorPassword)
    const view = await call(server.baseUrl, fresh, 'GET', '/api/connections')
    expect(connectionsOf(view).length).toBeGreaterThan(0)
    expect(view.json?.activeId).toBeNull()
  })

  it('is remembered for a user across sign-ins and is separate for each user', async () => {
    const list = await call(server.baseUrl, viewer, 'GET', '/api/connections')
    const connections = connectionsOf(list)
    const billing = connections.find((c) => c.name === 'billing')
    const orders = connections.find((c) => c.name === 'orders')

    const switched = await call(server.baseUrl, viewer, 'PUT', '/api/active-connection', {
      id: orders?.id,
    })
    expect(switched.status).toBe(200)
    await call(server.baseUrl, operator, 'PUT', '/api/active-connection', { id: billing?.id })

    const again = await signIn(server.baseUrl, 'vera', viewerPassword)
    const viewerView = await call(server.baseUrl, again, 'GET', '/api/connections')
    expect(viewerView.json?.activeId).toBe(orders?.id)
    const operatorView = await call(server.baseUrl, operator, 'GET', '/api/connections')
    expect(operatorView.json?.activeId).toBe(billing?.id)
  })

  it('refuses a connection that does not exist', async () => {
    const refused = await call(server.baseUrl, viewer, 'PUT', '/api/active-connection', {
      id: '999999',
    })
    expect(refused.status).toBe(404)
    expect((await call(server.baseUrl, viewer, 'PUT', '/api/active-connection', {})).status).toBe(
      400,
    )
  })

  it('is cleared to none, not to another connection, when the active one is deleted', async () => {
    const created = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'zzz-last',
      writeUrl,
    })
    await call(server.baseUrl, admin, 'PUT', '/api/active-connection', { id: created.json?.id })
    expect((await call(server.baseUrl, admin, 'GET', '/api/connections')).json?.activeId).toBe(
      created.json?.id,
    )
    await call(server.baseUrl, admin, 'DELETE', `/api/connections/${created.json?.id}`)
    const view = await call(server.baseUrl, admin, 'GET', '/api/connections')
    expect(connectionsOf(view).length).toBeGreaterThan(0)
    expect(view.json?.activeId).toBeNull()
  })

  it('is keyed to the user, so a recreated username does not inherit the old choice', async () => {
    await seedUser('temp', 'temp-password-123', 'viewer')
    const first = await signIn(server.baseUrl, 'temp', 'temp-password-123')
    const orders = connectionsOf(await call(server.baseUrl, first, 'GET', '/api/connections')).find(
      (c) => c.name === 'orders',
    )
    await call(server.baseUrl, first, 'PUT', '/api/active-connection', { id: orders?.id })
    expect((await call(server.baseUrl, first, 'GET', '/api/connections')).json?.activeId).toBe(
      orders?.id,
    )

    await query(database.url, "DELETE FROM users WHERE username = 'temp'")
    const orphans = await query<{ n: string }>(
      database.url,
      'SELECT count(*)::text AS n FROM active_connections WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM users)',
    )
    expect(orphans[0]?.n).toBe('0')

    await seedUser('temp', 'temp-password-123', 'viewer')
    const second = await signIn(server.baseUrl, 'temp', 'temp-password-123')
    expect(
      (await call(server.baseUrl, second, 'GET', '/api/connections')).json?.activeId,
    ).toBeNull()
  })
})

describe('input that must be a 400, never a 500', () => {
  it.each([
    ['a NUL in the name', { name: 'a\u0000b', writeUrl }],
    ['a NUL in the write url', { name: 'nul-url', writeUrl: `${writeUrl}\u0000` }],
    ['a name over 64 characters', { name: 'n'.repeat(500), writeUrl }],
    ['a multi-host url', { name: 'multi', writeUrl: 'postgres://u:p@h1:5432,h2:5432/db' }],
  ])('refuses %s', async (_label, body) => {
    const refused = await call(server.baseUrl, admin, 'POST', '/api/connections', body)
    expect(refused.status).toBe(400)
    expect(refused.json?.error).toBe('bad_request')
    const edit = await call(server.baseUrl, admin, 'PUT', '/api/connections/1', body)
    expect(edit.status).toBe(400)
  })

  it('names the reason a multi-host url is refused', async () => {
    const refused = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'multi',
      writeUrl: 'postgres://u:p@h1:5432,h2:5432/db',
    })
    expect(String(refused.json?.message)).toMatch(/more than one host.*one server/)
  })
})

describe('paths that differ only by case or encoding', () => {
  it.each([
    '/Connections',
    '/CONNECTIONS',
    '/%63onnections',
    '/%43onnections',
    '//connections',
    '/connections/%2e%2e/connections',
    '/API/connections/1',
    '/Api/Connections/1',
    '/api//connections/1',
    '/%61pi/connections/1',
    '/api/connections%2F1',
    '/Audit-Log',
    '/USERS',
    '/%2563onnections',
    '/connections%00',
    '/%zz',
  ])('are not served to a viewer: %s', async (path) => {
    for (const accept of ['application/json', 'text/html']) {
      const headers = { cookie: viewer.cookie, accept }
      let response = await fetch(`${server.baseUrl}${path}`, { headers, redirect: 'manual' })
      let text = await response.text()
      expect(text).not.toContain('pharos_t_')
      expect(text).not.toContain('Add connection')
      if (response.status >= 300 && response.status < 400) {
        const target = response.headers.get('location')
        expect(target, `${path} as ${accept}: a redirect names its target`).not.toBeNull()
        response = await fetch(new URL(target as string, server.baseUrl), {
          headers,
          redirect: 'manual',
        })
        text = await response.text()
        expect(text).not.toContain('pharos_t_')
        expect(text).not.toContain('Add connection')
      }
      expect(response.status, `${path} as ${accept}`).toBeGreaterThanOrEqual(400)
    }
  })

  it('are not served to an admin either when the router has no such route', async () => {
    const response = await fetch(`${server.baseUrl}/Connections`, {
      headers: { cookie: admin.cookie, accept: 'text/html' },
    })
    expect(response.status).toBe(404)
  })
})

describe('the repository against a real store', () => {
  let pool: pg.Pool
  const actor: Principal = { userId: null, username: 'repo-test', role: 'admin', csrfToken: null }
  const key = Buffer.alloc(32, 41)
  const otherKey = Buffer.alloc(32, 42)

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: database.url })
  })

  afterAll(async () => {
    await pool.end()
  })

  async function make(name: string, input: { read?: string; write?: string } = {}) {
    return createConnection(
      pool,
      key,
      actor,
      parseConnectionInput({ name, writeUrl: input.write ?? writeUrl, readUrl: input.read }),
      passed,
    )
  }

  it('binds each ciphertext to its row: a value copied to another row cannot be used', async () => {
    const a = await make('bound-a', { read: readUrl })
    const b = await make('bound-b', { read: readUrl })
    await resolveConnectionUrls(pool, key, a.id)
    await query(
      database.url,
      `UPDATE connections SET write_url_encrypted = (SELECT write_url_encrypted FROM connections WHERE id = ${a.id}) WHERE id = ${b.id}`,
    )
    await expect(resolveConnectionUrls(pool, key, b.id)).rejects.toThrow(ConnectionDecryptionError)
    await query(
      database.url,
      `UPDATE connections SET read_url_encrypted = (SELECT write_url_encrypted FROM connections WHERE id = ${a.id}) WHERE id = ${a.id}`,
    )
    await expect(resolveConnectionUrls(pool, key, a.id)).rejects.toThrow(ConnectionDecryptionError)
  })

  it('refuses to use a connection under the wrong key and offers the edit form instead of an error', async () => {
    const made = await make('wrong-key', { read: readUrl })
    await expect(resolveConnectionUrls(pool, otherKey, made.id)).rejects.toThrow(
      /"wrong-key".*cannot be used.*does not match/,
    )
    const form = await connectionForEdit(pool, otherKey, made.id)
    expect(form).toMatchObject({ keyMismatch: true, name: 'wrong-key', usesOneUrl: false })
    expect(form).not.toHaveProperty('writeUrlMasked')
  })

  it('stays unusable until every undecryptable string is replaced', async () => {
    const made = await make('half-fixed', { read: readUrl })
    await updateConnection(
      pool,
      otherKey,
      made.id,
      parseConnectionInput({ writeUrl: `postgres://w:${dbPassword}@new:5432/x` }),
      passed,
      actor,
    )
    await expect(resolveConnectionUrls(pool, otherKey, made.id)).rejects.toThrow(
      ConnectionDecryptionError,
    )
    expect(await connectionForEdit(pool, otherKey, made.id)).toMatchObject({ keyMismatch: true })
    await updateConnection(
      pool,
      otherKey,
      made.id,
      parseConnectionInput({ readUrl: `postgres://r:${readPassword}@new:5432/x` }),
      passed,
      actor,
    )
    const urls = await resolveConnectionUrls(pool, otherKey, made.id)
    expect(urls.writeUrl).toBe(`postgres://w:${dbPassword}@new:5432/x`)
    expect(urls.readUrl).toBe(`postgres://r:${readPassword}@new:5432/x`)
  })

  it('answers a concurrent edit and delete with success or not-found, never a crash', async () => {
    for (let round = 0; round < 15; round += 1) {
      const made = await make(`race-${round}`)
      const settled = await Promise.allSettled([
        updateConnection(
          pool,
          key,
          made.id,
          parseConnectionInput({ name: `raced-${round}` }),
          passed,
          actor,
        ),
        deleteConnection(pool, made.id, actor),
        updateConnection(pool, key, made.id, parseConnectionInput({ writeUrl }), passed, actor),
      ])
      for (const outcome of settled) {
        if (outcome.status === 'rejected') {
          expect(outcome.reason).toBeInstanceOf(ConnectionNotFoundError)
        }
      }
      expect(settled[1]?.status).toBe('fulfilled')
      const left = await query<{ n: string }>(
        database.url,
        `SELECT count(*)::text AS n FROM connections WHERE id = ${made.id}`,
      )
      expect(left[0]?.n).toBe('0')
    }
  })

  it('answers an edit of a connection that is already gone with not-found', async () => {
    const made = await make('gone')
    await deleteConnection(pool, made.id, actor)
    await expect(
      updateConnection(pool, key, made.id, parseConnectionInput({ name: 'back' }), passed, actor),
    ).rejects.toThrow(ConnectionNotFoundError)
  })

  async function changeEntries(connectionId: string) {
    return query<{
      action: string
      actor: string
      actor_role: string
      connection_name: string
      target_ids: string[]
      parameters: Record<string, unknown>
      outcome: string
    }>(
      database.url,
      `SELECT action, actor, actor_role, connection_name, target_ids, parameters, outcome
         FROM audit_log WHERE connection_id = ${connectionId} ORDER BY id`,
    )
  }

  it('writes one audit entry for each create, edit and delete, with no connection string in it', async () => {
    const made = await make('audited', { read: readUrl })
    await updateConnection(
      pool,
      key,
      made.id,
      parseConnectionInput({
        name: 'audited-2',
        writeUrl: `postgres://w:${dbPassword}@new:5432/x`,
      }),
      passed,
      actor,
    )
    await deleteConnection(pool, made.id, actor)
    const entries = await changeEntries(made.id)
    expect(entries.map((entry) => entry.action)).toEqual([
      'connection_create',
      'connection_update',
      'connection_delete',
    ])
    for (const entry of entries) {
      expect(entry).toMatchObject({
        actor: 'repo-test',
        actor_role: 'admin',
        target_ids: [made.id],
        outcome: 'succeeded',
      })
    }
    expect(entries[1]?.connection_name).toBe('audited-2')
    expect(entries[1]?.parameters).toEqual({ changed: 'name, write', previousName: 'audited' })
    const everything = JSON.stringify(entries)
    expect(everything).not.toContain(dbPassword)
    expect(everything).not.toContain(readPassword)
    expect(everything).not.toContain('postgres://')
  })

  it('writes no audit entry for a change that fails', async () => {
    const made = await make('audit-dup-a')
    await make('audit-dup-b')
    await expect(
      updateConnection(
        pool,
        key,
        made.id,
        parseConnectionInput({ name: 'audit-dup-b' }),
        passed,
        actor,
      ),
    ).rejects.toThrow(DuplicateConnectionError)
    expect((await changeEntries(made.id)).map((entry) => entry.action)).toEqual([
      'connection_create',
    ])
  })

  it('keeps one shared choice for no-auth mode and cascades it away with the connection', async () => {
    const made = await make('no-auth-choice')
    expect(await activeConnectionId(pool, { anonymous: true })).toBeNull()
    await setActiveConnection(pool, { anonymous: true }, made.id)
    const other = await make('no-auth-other')
    await setActiveConnection(pool, { anonymous: true }, other.id)
    expect(await activeConnectionId(pool, { anonymous: true })).toBe(other.id)
    const rows = await query<{ n: string }>(
      database.url,
      'SELECT count(*)::text AS n FROM active_connections WHERE anonymous',
    )
    expect(rows[0]?.n).toBe('1')
    await deleteConnection(pool, other.id, actor)
    expect(await activeConnectionId(pool, { anonymous: true })).toBeNull()
  })
})

describe('a wrong encryption key at the server', () => {
  it('never skips or blanks the connection, and the admin can enter the strings again', async () => {
    const created = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'rekey-me',
      readUrl,
      writeUrl,
    })
    const id = String(created.json?.id)
    const wrong = await startServer({
      PHAROS_STORE_URL: database.url,
      PHAROS_AUTH_MODE: 'local',
      PHAROS_ENCRYPTION_KEY: otherEncryptionKey,
    })
    try {
      const who = await signIn(wrong.baseUrl, 'admin', adminPassword)
      const list = await call(wrong.baseUrl, who, 'GET', '/api/connections')
      expect(connectionsOf(list).map((c) => c.name)).toContain('rekey-me')

      const detail = await call(wrong.baseUrl, who, 'GET', `/api/connections/${id}`)
      expect(detail.status).toBe(200)
      expect(detail.json).toMatchObject({ keyMismatch: true, name: 'rekey-me', usesOneUrl: false })
      expect(String(detail.json?.message)).toMatch(
        /"rekey-me".*cannot be used.*encryption key does not match/,
      )
      expect(detail.json).not.toHaveProperty('writeUrlMasked')
      expect(detail.json).not.toHaveProperty('readUrlMasked')

      const partial = await call(wrong.baseUrl, who, 'PUT', `/api/connections/${id}`, {
        writeUrl: roles.other.url,
      })
      expect(partial.status).toBe(409)
      expect(partial.json?.error).toBe('key_mismatch')
      expect(String(partial.json?.message)).toMatch(/"rekey-me".*cannot be used/)
      expect(String(partial.json?.message)).toMatch(/Enter every URL of this connection again/)
      const still = await call(wrong.baseUrl, who, 'GET', `/api/connections/${id}`)
      expect(still.json).toMatchObject({ keyMismatch: true })

      const full = await call(wrong.baseUrl, who, 'PUT', `/api/connections/${id}`, {
        readUrl: roles.read.url,
        writeUrl: roles.other.url,
      })
      expect(full.status).toBe(200)
      const fixed = await call(wrong.baseUrl, who, 'GET', `/api/connections/${id}`)
      expect(fixed.json).toMatchObject({
        keyMismatch: false,
        readUrlMasked: masked(roles.read),
        writeUrlMasked: masked(roles.other),
      })

      const original = await call(server.baseUrl, admin, 'GET', `/api/connections/${id}`)
      expect(original.json).toMatchObject({ keyMismatch: true })
      for (const secret of secrets) {
        expect(`${detail.text}${fixed.text}${wrong.output()}`).not.toContain(secret)
      }
    } finally {
      await wrong.stop()
    }
  })
})

describe('the check that runs before a connection is saved', () => {
  async function count(): Promise<number> {
    const rows = await query<{ n: string }>(
      database.url,
      'SELECT count(*)::text AS n FROM connections',
    )
    return Number(rows[0]?.n)
  }

  it('refuses a wrong password and an unreachable server, names each url, and saves nothing', async () => {
    const before = await count()
    const wrongPassword = roles.both.url.replace(roles.both.password, 'Wp4-never-print-wrong')
    const refused = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'wrong-password',
      readUrl: 'postgres://nobody:Np5-never-print-closed@127.0.0.1:1/dbos',
      writeUrl: wrongPassword,
    })
    expect(refused.status).toBe(422)
    expect(refused.json?.error).toBe('connection_check_failed')
    const failures = refused.json?.failures as {
      name: string
      credential: string
      message: string
    }[]
    expect(failures.map((f) => [f.name, f.credential])).toEqual([
      ['unreachable', 'read'],
      ['unreachable', 'write'],
    ])
    expect(failures[0]?.message).toMatch(/nothing is listening/)
    expect(failures[1]?.message).toMatch(/refused the password/)
    expect(refused.text).not.toMatch(/Wp4-never-print-wrong|Np5-never-print-closed/)
    expect(await count()).toBe(before)
  })

  it('refuses a credential with a missing privilege and names the table and the privilege', async () => {
    const before = await count()
    const role = await dbos.makeRole('both')
    secrets.push(role.password)
    await dbos.admin(async (c) => {
      await c.query(`REVOKE INSERT ON dbos.workflow_input FROM ${role.name}`)
      await c.query(`REVOKE SELECT ON dbos.queues FROM ${role.name}`)
    })
    const refused = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'missing-privileges',
      writeUrl: role.url,
    })
    expect(refused.status).toBe(422)
    expect(refused.json?.failures).toEqual([
      expect.objectContaining({
        name: 'missing-privilege',
        credential: 'single',
        object: 'dbos.queues',
        privilege: 'SELECT',
      }),
      expect.objectContaining({
        name: 'missing-privilege',
        credential: 'single',
        object: 'dbos.workflow_input',
        privilege: 'INSERT',
      }),
    ])
    expect(await count()).toBe(before)
  })

  it('refuses a database outside the schema window with the one message, and leaves it unchanged', async () => {
    const before = await count()
    const old = await createDbosDatabase(108)
    try {
      const read = await old.makeRole('read', 108)
      const write = await old.makeRole('write', 108)
      secrets.push(read.password, write.password)
      const fingerprint = await old.fingerprint()
      const refused = await call(server.baseUrl, admin, 'POST', '/api/connections', {
        name: 'too-old',
        readUrl: read.url,
        writeUrl: write.url,
      })
      expect(refused.status).toBe(422)
      expect(refused.json?.failures).toEqual([
        {
          name: 'unsupported-schema-version',
          credential: 'read',
          message: unsupportedSchemaVersionMessage(108),
        },
      ])
      expect(await old.fingerprint()).toBe(fingerprint)
    } finally {
      await old.drop()
    }
    expect(await count()).toBe(before)
  })

  it('keeps the stored connection as it was when an edit fails the check', async () => {
    const created = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'edit-refused',
      readUrl,
      writeUrl,
    })
    const id = String(created.json?.id)
    const broken = roles.both.url.replace(roles.both.password, 'Bp6-never-print-broken')
    const refused = await call(server.baseUrl, admin, 'PUT', `/api/connections/${id}`, {
      name: 'renamed-anyway',
      writeUrl: broken,
    })
    expect(refused.status).toBe(422)
    const detail = await call(server.baseUrl, admin, 'GET', `/api/connections/${id}`)
    expect(detail.json).toMatchObject({
      name: 'edit-refused',
      readUrlMasked: masked(roles.read),
      writeUrlMasked: masked(roles.both),
    })
    const listed = connectionsOf(await call(server.baseUrl, admin, 'GET', '/api/connections'))
    expect(listed.find((c) => c.id === id)).toMatchObject({ status: 'passed' })
  })

  it('checks a saved connection on request and records a later failure and the recovery', async () => {
    const role = await dbos.makeRole('both')
    secrets.push(role.password)
    const created = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'rechecked',
      writeUrl: role.url,
    })
    const id = String(created.json?.id)
    expect(created.json).toMatchObject({ status: 'passed' })

    await dbos.admin((c) => c.query(`REVOKE DELETE ON dbos.workflow_output FROM ${role.name}`))
    const failed = await call(server.baseUrl, admin, 'POST', `/api/connections/${id}/check`)
    expect(failed.status).toBe(200)
    expect(failed.json?.summary).toMatchObject({ status: 'failed', schemaVersion: 132 })
    expect(failed.json?.summary).toMatchObject({
      failures: [
        {
          name: 'missing-privilege',
          message: expect.stringContaining('DELETE on dbos.workflow_output'),
        },
      ],
    })
    const listed = connectionsOf(await call(server.baseUrl, admin, 'GET', '/api/connections'))
    expect(listed.find((c) => c.id === id)).toMatchObject({ status: 'failed' })

    await dbos.admin((c) => c.query(`GRANT DELETE ON dbos.workflow_output TO ${role.name}`))
    const passed = await call(server.baseUrl, admin, 'POST', `/api/connections/${id}/check`)
    expect(passed.json?.summary).toMatchObject({ status: 'passed', failures: [] })
  })

  it('lets only an admin run the check on a saved connection', async () => {
    const list = connectionsOf(await call(server.baseUrl, admin, 'GET', '/api/connections'))
    const id = list[0]?.id
    for (const who of [viewer, operator]) {
      expect((await call(server.baseUrl, who, 'POST', `/api/connections/${id}/check`)).status).toBe(
        403,
      )
    }
    expect(
      (await call(server.baseUrl, admin, 'POST', '/api/connections/999999/check')).status,
    ).toBe(404)
  })
})

describe('a saved connection whose database later leaves the schema window', () => {
  it('shows the unsupported-version message on the screens and runs no query against it', async () => {
    const db = await createDbosDatabase(132)
    try {
      const role = await db.makeRole('both')
      secrets.push(role.password)
      const created = await call(server.baseUrl, admin, 'POST', '/api/connections', {
        name: 'upgraded-later',
        writeUrl: role.url,
      })
      const id = String(created.json?.id)
      await call(server.baseUrl, admin, 'PUT', '/api/active-connection', { id })

      const asAdmin = await call(server.baseUrl, admin, 'GET', '/api/active-connection/gate')
      expect(asAdmin.json).toEqual({
        state: 'ok',
        connection: 'upgraded-later',
        schemaVersion: 132,
      })

      await db.setSchemaVersion(firstUnsupported)
      const fingerprint = await db.fingerprint()
      const blocked = await call(server.baseUrl, admin, 'GET', '/api/active-connection/gate')
      expect(blocked.json).toEqual({
        state: 'unsupported',
        connection: 'upgraded-later',
        schemaVersion: firstUnsupported,
        message: unsupportedSchemaVersionMessage(firstUnsupported),
      })
      for (const path of ['/workflows', '/queues', '/schedules', '/executors', '/']) {
        const page = await call(server.baseUrl, admin, 'GET', path, undefined, 'text/html')
        expect(page.status, path).toBe(200)
        expect(page.text, path).toContain(unsupportedSchemaVersionMessage(firstUnsupported))
        expect(page.text, path).not.toContain('Loading workflows')
      }
      expect(await db.fingerprint()).toBe(fingerprint)

      await db.setSchemaVersion(132)
      const page = await call(server.baseUrl, admin, 'GET', '/workflows', undefined, 'text/html')
      expect(page.text).toContain('Loading workflows')
      expect(page.text).not.toContain('unsupported schema version')
    } finally {
      await db.drop()
    }
  })

  it('says so when there is no active connection, the database is down or the key is wrong', async () => {
    await query(database.url, 'DELETE FROM active_connections')
    const none = await call(server.baseUrl, admin, 'GET', '/api/active-connection/gate')
    expect(none.json).toEqual({ state: 'none' })

    const db = await createDbosDatabase(132)
    const role = await db.makeRole('both')
    secrets.push(role.password)
    const created = await call(server.baseUrl, admin, 'POST', '/api/connections', {
      name: 'goes-down',
      writeUrl: role.url,
    })
    await call(server.baseUrl, admin, 'PUT', '/api/active-connection', { id: created.json?.id })
    await db.drop()
    const down = await call(server.baseUrl, admin, 'GET', '/api/active-connection/gate')
    expect(down.json).toMatchObject({ state: 'unreachable', connection: 'goes-down' })
    expect(down.text).not.toContain(role.password)
    const page = await call(server.baseUrl, admin, 'GET', '/workflows', undefined, 'text/html')
    expect(page.text).toContain('The database cannot be reached')

    const wrong = await startServer({
      PHAROS_STORE_URL: database.url,
      PHAROS_AUTH_MODE: 'local',
      PHAROS_ENCRYPTION_KEY: otherEncryptionKey,
    })
    try {
      const who = await signIn(wrong.baseUrl, 'admin', adminPassword)
      const unusable = await call(wrong.baseUrl, who, 'GET', '/api/active-connection/gate')
      expect(unusable.json).toMatchObject({ state: 'unusable', connection: 'goes-down' })
    } finally {
      await wrong.stop()
    }
  })
})

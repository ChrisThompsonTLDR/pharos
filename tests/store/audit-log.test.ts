import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assertAuditSafe, recordAudit, recordOutcome } from '../../src/server/actions/audit'
import { startChainAnchor, verifyChain } from '../../src/server/audit/chain'
import { hashPassword } from '../../src/server/auth/password'
import { defaultMigrationsDir, migrateStore } from '../../src/server/store'
import { createDbosDatabase, type DbosDatabase } from './dbos'
import { adminUrl, createDatabase, query, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const operatorPassword = 'operator-password-123'
const created = Date.now() - 60_000

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Entry = {
  id: string
  occurredAt: string
  actor: string
  actorId: string | null
  actorRole: string
  action: string
  connectionName: string | null
  targetIds: string[]
  targetCount: number
  outcome: string
  message: string | null
  parentId: string | null
  detailCount: number
}
type Page = { entries: Entry[]; nextCursor: string | null; pageSize: number }

type Owned = TestDatabase & { superUrl: string }

let store: Owned
let server: Server
let noAuthServer: Server
let data: DbosDatabase
let rejecting: DbosDatabase
let pool: pg.Pool
let admin: Signed
let viewer: Signed
let operator: Signed
let rejectedOperator: Signed
const secrets: string[] = []

async function ownedDatabase(): Promise<Owned> {
  const role = `ledger_${randomBytes(5).toString('hex')}`
  const password = `pw-${randomBytes(9).toString('hex')}`
  const database = await createDatabase()
  const name = new URL(database.url).pathname.slice(1)
  await query(adminUrl().toString(), `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER`)
  await query(adminUrl().toString(), `ALTER DATABASE ${name} OWNER TO ${role}`)
  const url = new URL(database.url)
  url.username = role
  url.password = password
  return {
    url: url.toString(),
    superUrl: database.url,
    async drop() {
      await database.drop()
      await query(adminUrl().toString(), `DROP ROLE IF EXISTS ${role}`)
    },
  }
}

async function signIn(username: string, password: string): Promise<Signed> {
  const csrf = await fetch(`${server.baseUrl}/api/auth/csrf`)
  const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const response = await fetch(`${server.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, cookie: loginCookie },
    body: JSON.stringify({ username, password }),
  })
  expect(response.status).toBe(200)
  const cookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const body = (await response.json()) as { csrfToken: string }
  return { cookie, csrfToken: body.csrfToken }
}

async function callOn(
  base: string,
  who: Signed | null,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(who === null ? {} : { cookie: who.cookie, 'x-csrf-token': who.csrfToken }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text)
  } catch {
    json = {}
  }
  return { status: response.status, text, json }
}

const call = (who: Signed | null, method: string, path: string, body?: unknown) =>
  callOn(server.baseUrl, who, method, path, body)

async function pageOf(search = '', base = server.baseUrl, who: Signed | null = admin) {
  const reply = await callOn(base, who, 'GET', `/api/audit${search}`)
  expect(reply.status, reply.text).toBe(200)
  return reply.json as unknown as Page
}

const count = async () =>
  Number((await query<{ n: string }>(store.url, 'SELECT count(*) AS n FROM audit_log'))[0]?.n)

async function addRows(
  rows: readonly { at: string; actor: string; action: string; outcome?: string }[],
) {
  for (const row of rows) {
    await pool.query(
      `INSERT INTO audit_log (occurred_at, actor, actor_role, action, outcome)
       VALUES ($1::timestamptz, $2, 'operator', $3, $4)`,
      [row.at, row.actor, row.action, row.outcome ?? 'succeeded'],
    )
  }
}

async function seedWorkflow(into: DbosDatabase, id: string) {
  await into.admin((c) =>
    c.query(
      `INSERT INTO dbos.workflow_status
         (workflow_uuid, status, name, queue_name, application_version, application_name,
          executor_id, created_at, updated_at, started_at_epoch_ms)
       VALUES ($1, 'PENDING', 'sleeper', 'payments', 'v7', 'shop', 'exec-9', $2, $2, $3)`,
      [id, created, created + 10],
    ),
  )
}

async function cancelAs(who: Signed, id: string) {
  const seen = await call(who, 'GET', `/api/workflow-actions/cancel-scope?id=${id}`)
  expect(seen.status, seen.text).toBe(200)
  return call(who, 'POST', '/api/workflow-actions/cancel', {
    id,
    cancelChildren: false,
    expectedCount: seen.json.affected,
    scope: seen.json.scope,
  })
}

beforeAll(async () => {
  store = await ownedDatabase()
  data = await createDbosDatabase(132, { workflowTables: true })
  rejecting = await createDbosDatabase(132, { workflowTables: true })
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
  })
  pool = new pg.Pool({ connectionString: store.url })
  for (const [name, password, role] of [
    ['vera', viewerPassword, 'viewer'],
    ['oscar', operatorPassword, 'operator'],
    ['rhea', operatorPassword, 'operator'],
  ] as const) {
    await pool.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
      name,
      await hashPassword(password),
      role,
    ])
  }
  admin = await signIn('admin', adminPassword)
  viewer = await signIn('vera', viewerPassword)
  operator = await signIn('oscar', operatorPassword)
  rejectedOperator = await signIn('rhea', operatorPassword)
  const read = await data.makeRole('read')
  const write = await data.makeRole('write')
  const rejectRead = await rejecting.makeRole('read')
  const rejectWrite = await rejecting.makeRole('write')
  secrets.push(read.password, write.password, rejectRead.password, rejectWrite.password)
  const main = await call(admin, 'POST', '/api/connections', {
    name: 'ledger-main',
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(main.status).toBe(201)
  const other = await call(admin, 'POST', '/api/connections', {
    name: 'ledger-rejecting',
    readUrl: rejectRead.url,
    writeUrl: rejectWrite.url,
  })
  expect(other.status).toBe(201)
  expect(
    (await call(operator, 'PUT', '/api/active-connection', { id: String(main.json.id) })).status,
  ).toBe(200)
  expect(
    (await call(rejectedOperator, 'PUT', '/api/active-connection', { id: String(other.json.id) }))
      .status,
  ).toBe(200)
  await rejecting.admin((c) =>
    c.query(`REVOKE UPDATE ON dbos.workflow_status FROM ${rejectWrite.name}`),
  )
  noAuthServer = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'insecure-no-auth',
  })
}, 180_000)

afterAll(async () => {
  await noAuthServer?.stop()
  await server?.stop()
  await pool?.end()
  await store?.drop()
  await data?.drop()
  await rejecting?.drop()
})

describe('who may read the audit log', () => {
  it('refuses every role below admin on the API and the page, and a request with no session', async () => {
    for (const who of [viewer, operator]) {
      const api = await callOn(server.baseUrl, who, 'GET', '/api/audit')
      expect(api.status).toBe(403)
      expect(api.json.required).toBe('admin')
      const page = await callOn(server.baseUrl, who, 'GET', '/audit-log')
      expect(page.status).toBe(403)
      const withQuery = await callOn(server.baseUrl, who, 'GET', '/api/audit?actor=admin')
      expect(withQuery.status).toBe(403)
      const encoded = await callOn(server.baseUrl, who, 'GET', '/api/%41udit')
      expect([400, 403]).toContain(encoded.status)
    }
    expect((await callOn(server.baseUrl, null, 'GET', '/api/audit')).status).toBe(401)
  })

  it('lets an admin read it', async () => {
    expect((await callOn(server.baseUrl, admin, 'GET', '/api/audit')).status).toBe(200)
  })
})

describe('listing entries', () => {
  it('lists newest first with the actor, action, targets, outcome and time', async () => {
    await addRows([
      { at: '2031-01-01T10:00:00Z', actor: 'list-a', action: 'list-one' },
      { at: '2031-01-01T11:00:00Z', actor: 'list-b', action: 'list-two', outcome: 'refused' },
    ])
    const page = await pageOf('?from=2031-01-01T00:00Z&to=2031-01-02T00:00Z')
    expect(page.pageSize).toBe(100)
    expect(page.entries.map((e) => e.actor)).toEqual(['list-b', 'list-a'])
    expect(page.entries[0]).toMatchObject({
      action: 'list-two',
      outcome: 'refused',
      occurredAt: '2031-01-01T11:00:00.000000Z',
      targetIds: [],
      targetCount: 0,
      parentId: null,
      detailCount: 0,
    })
  })

  it('filters by actor, by action and by time range, alone and together', async () => {
    await addRows([
      { at: '2032-03-01T08:00:00Z', actor: 'fil-ann', action: 'fil-cancel' },
      { at: '2032-03-02T08:00:00Z', actor: 'fil-ann', action: 'fil-resume' },
      { at: '2032-03-03T08:00:00Z', actor: 'fil-bob', action: 'fil-cancel' },
      { at: '2032-03-04T08:00:00Z', actor: 'fil-bob', action: 'fil-resume' },
    ])
    const only = async (search: string) =>
      (await pageOf(search)).entries.map((e) => `${e.actor}/${e.action}`)
    expect(await only('?actor=fil-ann')).toEqual(['fil-ann/fil-resume', 'fil-ann/fil-cancel'])
    expect(await only('?action=fil-cancel')).toEqual(['fil-bob/fil-cancel', 'fil-ann/fil-cancel'])
    expect(await only('?actor=fil-bob&action=fil-resume')).toEqual(['fil-bob/fil-resume'])
    expect(await only('?from=2032-03-02T00:00Z&to=2032-03-03T23:59Z')).toEqual([
      'fil-bob/fil-cancel',
      'fil-ann/fil-resume',
    ])
    expect(await only('?actor=fil-ann&from=2032-03-02T00:00Z')).toEqual(['fil-ann/fil-resume'])
    expect(await only('?actor=nobody-at-all')).toEqual([])
  })

  it('refuses a malformed filter or an unknown parameter instead of ignoring it', async () => {
    for (const search of ['?from=tomorrow', '?offset=100', '?after=7', '?parent=x']) {
      const reply = await callOn(server.baseUrl, admin, 'GET', `/api/audit${search}`)
      expect(reply.status, search).toBe(400)
      expect(reply.json.error).toBe('bad_request')
    }
  })
})

describe('paging', () => {
  it('pages 100 at a time with a keyset cursor and never repeats or skips a row, even on equal times', async () => {
    await pool.query(
      `INSERT INTO audit_log (occurred_at, actor, actor_role, action, outcome)
       SELECT '2033-05-05T05:05:05Z'::timestamptz + make_interval(secs => g / 3),
              'paging', 'operator', 'page-' || g, 'succeeded'
         FROM generate_series(1, 250) AS g`,
    )
    const seen: Entry[] = []
    const sizes: number[] = []
    let cursor: string | null = null
    do {
      const page: Page = await pageOf(
        `?actor=paging${cursor === null ? '' : `&after=${encodeURIComponent(cursor)}`}`,
      )
      sizes.push(page.entries.length)
      seen.push(...page.entries)
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(sizes).toEqual([100, 100, 50])
    expect(new Set(seen.map((e) => e.id)).size).toBe(250)
    const times = seen.map((e) => e.occurredAt)
    expect(times).toEqual([...times].sort().reverse())
    const idsAtOneTime = seen
      .filter((e) => e.occurredAt === seen[0]?.occurredAt)
      .map((e) => Number(e.id))
    expect(idsAtOneTime.length).toBeGreaterThan(1)
    expect(idsAtOneTime).toEqual([...idsAtOneTime].sort((a, b) => b - a))
  })

  it('gives no cursor when the last page is full but nothing follows', async () => {
    await pool.query(
      `INSERT INTO audit_log (occurred_at, actor, actor_role, action, outcome)
       SELECT '2034-01-01T00:00:00Z'::timestamptz + make_interval(secs => g),
              'exact', 'viewer', 'exact', 'succeeded'
         FROM generate_series(1, 100) AS g`,
    )
    const page = await pageOf('?actor=exact')
    expect(page.entries).toHaveLength(100)
    expect(page.nextCursor).toBeNull()
  })
})

describe('the log cannot be edited', () => {
  it('has no route to change or delete an entry, and a direct request changes nothing', async () => {
    await addRows([{ at: '2035-01-01T00:00:00Z', actor: 'untouched', action: 'keep' }])
    const before = await count()
    const id = (await pageOf('?actor=untouched')).entries[0]?.id as string
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const path of ['/api/audit', `/api/audit/${id}`]) {
        const reply = await call(
          admin,
          method,
          path,
          method === 'DELETE' ? undefined : { actor: 'x' },
        )
        expect(reply.status, `${method} ${path}`).toBeGreaterThanOrEqual(400)
        expect(reply.status, `${method} ${path}`).toBeLessThan(500)
      }
    }
    const csrfLess = await callOn(
      server.baseUrl,
      { ...admin, csrfToken: 'wrong' },
      'DELETE',
      `/api/audit/${id}`,
    )
    expect(csrfLess.status).toBe(403)
    const crossSite = await callOn(server.baseUrl, admin, 'DELETE', `/api/audit/${id}`, undefined, {
      'sec-fetch-site': 'cross-site',
    })
    expect(crossSite.status).toBe(403)
    expect(await count()).toBe(before)
    expect((await pageOf('?actor=untouched')).entries[0]?.action).toBe('keep')
  })

  it('refuses an update, a delete and a truncate through the store connection, which is not a superuser', async () => {
    const client = new pg.Client({ connectionString: store.url })
    await client.connect()
    try {
      const me = await client.query<{ super: boolean }>(
        'SELECT rolsuper AS super FROM pg_roles WHERE rolname = current_user',
      )
      expect(me.rows[0]?.super).toBe(false)
      for (const sql of [
        `UPDATE audit_log SET actor = 'forged'`,
        `DELETE FROM audit_log`,
        `TRUNCATE audit_log`,
      ]) {
        await expect(client.query(sql), sql).rejects.toMatchObject({
          code: '42501',
          message: expect.stringMatching(/permission denied/),
        })
      }
    } finally {
      await client.end()
    }
    expect(
      (
        await query<{ n: string }>(
          store.url,
          `SELECT count(*) AS n FROM audit_log WHERE actor = 'forged'`,
        )
      )[0]?.n,
    ).toBe('0')
  })

  it('refuses them for a superuser too, by the trigger', async () => {
    const client = new pg.Client({ connectionString: store.superUrl })
    await client.connect()
    try {
      for (const sql of [
        `UPDATE audit_log SET actor = 'forged'`,
        `DELETE FROM audit_log`,
        `TRUNCATE audit_log`,
      ]) {
        await expect(client.query(sql), sql).rejects.toMatchObject({
          code: '42501',
          message: expect.stringMatching(/append-only/),
        })
      }
    } finally {
      await client.end()
    }
  })
})

type Chained = { db: Owned; pool: pg.Pool; ids: string[] }

const chainEntry = (n: number) => ({
  actor: 'chain',
  actorId: '1',
  actorRole: 'operator' as const,
  action: `chain-${n}`,
  connectionId: null,
  connectionName: null,
  targetIds: [`w${n}`],
  parameters: { n },
  outcome: 'succeeded' as const,
  message: null,
})

async function withChain(rows: number, work: (c: Chained) => Promise<void>) {
  const db = await ownedDatabase()
  try {
    await migrateStore(db.url, defaultMigrationsDir, () => {})
    const owned = new pg.Pool({ connectionString: db.url })
    try {
      const ids: string[] = []
      for (let n = 1; n <= rows; n++) {
        ids.push(await recordAudit(owned, chainEntry(n)))
      }
      await work({ db, pool: owned, ids })
    } finally {
      await owned.end()
    }
  } finally {
    await db.drop()
  }
}

async function asOwner(chained: Chained, statements: readonly string[]) {
  for (const sql of statements) {
    await chained.pool.query(sql)
  }
}

describe('the hash chain', () => {
  it('is intact after ordinary writes and names the newest entry', async () => {
    await withChain(4, async ({ pool: p, ids }) => {
      expect(await verifyChain(p)).toMatchObject({
        state: 'intact',
        throughId: ids[3],
        chainedRows: 4,
      })
    })
  })

  it('stays one valid chain under concurrent writers', async () => {
    await withChain(1, async ({ pool: p }) => {
      await Promise.all(Array.from({ length: 40 }, (_, i) => recordAudit(p, chainEntry(i + 2))))
      expect(await verifyChain(p)).toMatchObject({ state: 'intact', chainedRows: 41 })
      const seqs = await p.query<{ seq: string }>(
        'SELECT chain_seq::text AS seq FROM audit_log ORDER BY audit_log.chain_seq',
      )
      expect(seqs.rows.map((r) => r.seq)).toEqual(
        Array.from({ length: 41 }, (_, i) => String(i + 1)),
      )
    })
  })

  it('ignores a hash or sequence number the writer supplies', async () => {
    await withChain(2, async ({ pool: p }) => {
      await p.query(
        `INSERT INTO audit_log (actor, actor_role, action, outcome, chain_seq, row_hash)
         VALUES ('sneaky', 'admin', 'x', 'succeeded', 1, '\\x00')`,
      )
      expect(await verifyChain(p)).toMatchObject({ state: 'intact', chainedRows: 3 })
    })
  })

  it('reports the row an owner changed after disabling the trigger and granting itself UPDATE', async () => {
    await withChain(4, async (chained) => {
      await asOwner(chained, [
        'GRANT UPDATE ON audit_log TO CURRENT_USER',
        'ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_change',
        `UPDATE audit_log SET message = 'rewritten' WHERE id = ${chained.ids[1]}`,
      ])
      expect(await verifyChain(chained.pool)).toMatchObject({
        state: 'broken',
        brokenAtId: chained.ids[1],
      })
    })
  })

  it('reports the first row when an owner rewrites a whole column with ALTER TABLE ... USING', async () => {
    await withChain(3, async (chained) => {
      await asOwner(chained, ["ALTER TABLE audit_log ALTER COLUMN actor TYPE text USING 'forged'"])
      expect(await verifyChain(chained.pool)).toMatchObject({
        state: 'broken',
        brokenAtId: chained.ids[0],
      })
    })
  })

  it('reports the row after one an owner deleted', async () => {
    await withChain(4, async (chained) => {
      await asOwner(chained, [
        'GRANT DELETE ON audit_log TO CURRENT_USER',
        'ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_change',
        `DELETE FROM audit_log WHERE id = ${chained.ids[1]}`,
      ])
      expect(await verifyChain(chained.pool)).toMatchObject({
        state: 'broken',
        brokenAtId: chained.ids[2],
        reason: expect.stringMatching(/missing/),
      })
    })
  })

  it('reports a row written without a hash after the chain began', async () => {
    await withChain(2, async (chained) => {
      await asOwner(chained, [
        'ALTER TABLE audit_log DISABLE TRIGGER audit_log_zz_chain',
        `INSERT INTO audit_log (actor, actor_role, action, outcome) VALUES ('slipped', 'admin', 'x', 'succeeded')`,
      ])
      const slipped = await chained.pool.query<{ id: string }>(
        `SELECT id::text FROM audit_log WHERE actor = 'slipped'`,
      )
      expect(await verifyChain(chained.pool)).toMatchObject({
        state: 'broken',
        brokenAtId: slipped.rows[0]?.id,
      })
    })
  })

  it('is empty before any chained entry, and chains from the migration point over older rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-migrations-'))
    const db = await ownedDatabase()
    try {
      for (const file of readdirSync(defaultMigrationsDir)) {
        if (file < '1795260000000') {
          copyFileSync(join(defaultMigrationsDir, file), join(dir, file))
        }
      }
      await migrateStore(db.url, dir, () => {})
      await query(
        db.url,
        `INSERT INTO audit_log (actor, actor_role, action, outcome)
         VALUES ('older', 'admin', 'cancel', 'succeeded'), ('older', 'admin', 'cancel', 'failed')`,
      )
      await migrateStore(db.url, defaultMigrationsDir, () => {})
      const p = new pg.Pool({ connectionString: db.url })
      try {
        expect(await verifyChain(p)).toEqual({ state: 'empty' })
        const id = await recordAudit(p, chainEntry(1))
        expect(await verifyChain(p)).toMatchObject({
          state: 'intact',
          throughId: id,
          chainedRows: 1,
        })
        const older = await p.query<{ n: string }>(
          `SELECT count(*) AS n FROM audit_log WHERE actor = 'older' AND row_hash IS NULL AND actor_id IS NULL`,
        )
        expect(older.rows[0]?.n).toBe('2')
      } finally {
        await p.end()
      }
    } finally {
      await db.drop()
      rmSync(dir, { recursive: true })
    }
  })

  it('is served to admins only and says intact on the live log', async () => {
    const reply = await callOn(server.baseUrl, admin, 'GET', '/api/audit/chain')
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json.state).toBe('intact')
    expect(reply.json.headHash).toMatch(/^[0-9a-f]{64}$/)
    for (const who of [viewer, operator]) {
      expect((await callOn(server.baseUrl, who, 'GET', '/api/audit/chain')).status).toBe(403)
    }
    expect((await callOn(server.baseUrl, null, 'GET', '/api/audit/chain')).status).toBe(401)
    const post = await callOn(server.baseUrl, admin, 'POST', '/api/audit/chain', {})
    expect(post.status).toBeGreaterThanOrEqual(400)
  })

  it('logs its head hash and no secret at start and on its interval', async () => {
    await withChain(2, async ({ pool: p, ids }) => {
      const lines: string[] = []
      const stop = startChainAnchor(
        p,
        (message) => lines.push(message),
        () => lines.push('ERROR'),
        50,
      )
      await new Promise((resolve) => setTimeout(resolve, 400))
      stop()
      expect(lines.length).toBeGreaterThanOrEqual(2)
      expect(lines[0]).toMatch(
        new RegExp(`^audit chain intact through entry #${ids[1]};.*head hash [0-9a-f]{64}$`),
      )
      expect(lines.join('\n')).not.toMatch(/ERROR|postgres:\/\//)
    })
  })
})

describe('what an entry keeps', () => {
  it('keeps the actor name and id and the connection name after the user and the connection are deleted', async () => {
    const made = await call(admin, 'POST', '/api/users', {
      username: 'gone-user',
      password: 'gone-user-password-1',
      role: 'operator',
    })
    expect(made.status, made.text).toBe(201)
    const userId = String((made.json.user as { id: string }).id)
    const gone = await signIn('gone-user', 'gone-user-password-1')
    const connection = await call(admin, 'POST', '/api/connections', {
      name: 'gone-connection',
      readUrl: (await data.makeRole('read')).url,
      writeUrl: (await data.makeRole('write')).url,
    })
    expect(connection.status, connection.text).toBe(201)
    const connectionId = String(connection.json.id)
    expect((await call(gone, 'PUT', '/api/active-connection', { id: connectionId })).status).toBe(
      200,
    )
    await seedWorkflow(data, 'wf-gone')
    expect((await cancelAs(gone, 'wf-gone')).status).toBe(200)

    const written = (await pageOf('?actor=gone-user')).entries
    expect(written.map((e) => e.outcome)).toEqual(['succeeded', 'attempted'])
    for (const entry of written) {
      expect(entry).toMatchObject({
        actor: 'gone-user',
        actorId: userId,
        connectionName: 'gone-connection',
      })
    }

    expect((await call(admin, 'DELETE', `/api/users/${userId}`)).status).toBe(200)
    expect((await call(admin, 'DELETE', `/api/connections/${connectionId}`)).status).toBe(200)
    const after = (await pageOf('?actor=gone-user')).entries
    expect(after).toEqual(written)
    expect((await query(store.url, `SELECT 1 FROM users WHERE id = ${userId}`)).length).toBe(0)
  })

  it('shows the no-auth actor as anonymous, with no user id', async () => {
    const refused = await callOn(
      noAuthServer.baseUrl,
      null,
      'POST',
      '/api/workflow-actions/cancel',
      {},
    )
    expect(refused.status).toBe(400)
    const page = await pageOf('?actor=anonymous', noAuthServer.baseUrl, null)
    expect(page.entries[0]).toMatchObject({
      actor: 'anonymous',
      actorId: null,
      actorRole: 'admin',
      action: 'cancel',
      outcome: 'refused',
    })
  })
})

describe('bulk summaries and their detail entries', () => {
  it('links a summary entry to its per-id detail entries and back', async () => {
    const base = {
      actor: 'bulk-actor',
      actorId: '1',
      actorRole: 'operator' as const,
      connectionId: null,
      connectionName: 'bulk-conn',
      parameters: {},
      message: null,
    }
    const summary = await recordAudit(pool, {
      ...base,
      action: 'bulk-cancel',
      targetIds: ['w1', 'w2', 'w3'],
      outcome: 'succeeded',
    })
    for (const id of ['w1', 'w2', 'w3']) {
      await recordAudit(pool, {
        ...base,
        action: 'cancel',
        targetIds: [id],
        outcome: 'succeeded',
        parentEntryId: summary,
      })
    }
    const all = (await pageOf('?actor=bulk-actor')).entries
    const top = all.find((e) => e.id === summary)
    expect(top).toMatchObject({
      action: 'bulk-cancel',
      detailCount: 3,
      parentId: null,
      targetCount: 3,
    })
    const details = (await pageOf(`?parent=${summary}`)).entries
    expect(details.map((e) => e.targetIds[0])).toEqual(['w3', 'w2', 'w1'])
    for (const detail of details) {
      expect(detail.parentId).toBe(summary)
      expect(detail.detailCount).toBe(0)
    }
  })

  it('refuses a detail entry whose summary does not exist', async () => {
    await expect(
      recordAudit(pool, {
        actor: 'bulk-actor',
        actorId: '1',
        actorRole: 'operator',
        action: 'cancel',
        connectionId: null,
        connectionName: null,
        targetIds: ['w9'],
        parameters: {},
        outcome: 'succeeded',
        message: null,
        parentEntryId: '999999999',
      }),
    ).rejects.toMatchObject({ code: '23503' })
  })

  describe('the rules of a summary link, as a role that is not a superuser', () => {
    const entry = {
      actor: 'rules-actor',
      actorId: '1',
      actorRole: 'operator' as const,
      action: 'cancel',
      connectionId: '5',
      connectionName: 'rules-conn',
      targetIds: ['w1'],
      parameters: {},
      outcome: 'succeeded' as const,
      message: null,
    }

    it('takes a detail entry that names an existing summary of the same connection', async () => {
      const summary = await recordAudit(pool, { ...entry, action: 'bulk-cancel' })
      const detail = await recordAudit(pool, { ...entry, parentEntryId: summary })
      expect(detail).not.toBe(summary)
    })

    it('refuses a detail entry as the summary of another, and a summary of another connection', async () => {
      const summary = await recordAudit(pool, { ...entry, action: 'bulk-cancel' })
      const detail = await recordAudit(pool, { ...entry, parentEntryId: summary })
      await expect(recordAudit(pool, { ...entry, parentEntryId: detail })).rejects.toMatchObject({
        code: '23000',
        message: expect.stringMatching(/detail entry/),
      })
      await expect(
        recordAudit(pool, { ...entry, connectionId: '6', parentEntryId: summary }),
      ).rejects.toMatchObject({ code: '23000', message: expect.stringMatching(/same connection/) })
    })

    it('refuses an entry that names itself as its summary', async () => {
      const next = await pool.query<{ id: string }>(
        `SELECT (last_value + 1)::text AS id FROM pg_sequences WHERE sequencename LIKE 'audit_log_id%'`,
      )
      const id = next.rows[0]?.id as string
      await expect(
        pool.query(
          `INSERT INTO audit_log (actor, actor_role, action, outcome, parent_entry_id)
           VALUES ('self', 'admin', 'x', 'succeeded', $1)`,
          [id],
        ),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^23(000|503)$/) })
    })
  })

  it('filters by actor id and includes the whole last millisecond of the end of a range', async () => {
    await pool.query(
      `INSERT INTO audit_log (occurred_at, actor, actor_id, actor_role, action, outcome)
       VALUES ('2040-01-01T10:30:59.500Z', 'by-id', 4242, 'operator', 'a', 'succeeded'),
              ('2040-01-01T11:00:00Z', 'by-id', 4243, 'operator', 'a', 'succeeded')`,
    )
    expect((await pageOf('?actorId=4242')).entries.map((e) => e.actorId)).toEqual(['4242'])
    const upTo = await pageOf('?actor=by-id&to=2040-01-01T10:30:59.999Z')
    expect(upTo.entries.map((e) => e.actorId)).toEqual(['4242'])
    const before = await pageOf('?actor=by-id&to=2040-01-01T10:30:59.400Z')
    expect(before.entries).toEqual([])
  })

  it('refuses out-of-range numbers and impossible dates with 400, never 500', async () => {
    for (const search of [
      '?parent=9223372036854775808',
      '?actorId=99999999999999999999',
      '?from=2026-02-31T00:00Z',
      '?from=0000-01-01T00:00Z',
      '?after=2026-02-30T08:30:00.000000Z_5',
      '?after=2026-11-20T08:30:00.000000Z_9223372036854775808',
    ]) {
      const reply = await callOn(server.baseUrl, admin, 'GET', `/api/audit${search}`)
      expect(reply.status, search).toBe(400)
    }
  })

  it('previews at most 20 target ids and still counts them all', async () => {
    const ids = Array.from({ length: 300 }, (_, i) => `many-${i}`)
    await recordAudit(pool, {
      actor: 'many-actor',
      actorId: '1',
      actorRole: 'operator',
      action: 'bulk-cancel',
      connectionId: null,
      connectionName: null,
      targetIds: ids,
      parameters: {},
      outcome: 'succeeded',
      message: null,
    })
    const entry = (await pageOf('?actor=many-actor')).entries[0]
    expect(entry?.targetCount).toBe(300)
    expect(entry?.targetIds).toHaveLength(20)
  })
})

describe('entries never hold a secret or a connection string', () => {
  it('holds none in the entries that connection and action flows wrote, in the store or in the API', async () => {
    await seedWorkflow(data, 'wf-scan-ok')
    await seedWorkflow(rejecting, 'wf-scan-failed')
    expect((await cancelAs(operator, 'wf-scan-ok')).status).toBe(200)
    expect((await cancelAs(rejectedOperator, 'wf-scan-failed')).status).toBe(502)
    expect(
      (await call(viewer, 'POST', '/api/workflow-actions/cancel', { id: 'wf-scan-ok' })).status,
    ).toBe(403)
    const rows = await query<{ text: string }>(
      store.url,
      'SELECT row_to_json(a)::text AS text FROM audit_log a',
    )
    expect(rows.length).toBeGreaterThan(5)
    const everything = `${rows.map((r) => r.text).join('\n')}\n${JSON.stringify(
      (await pageOf()).entries,
    )}`
    expect(secrets.length).toBeGreaterThan(0)
    for (const secret of secrets) {
      expect(everything).not.toContain(secret)
    }
    expect(everything).not.toMatch(/postgres(ql)?:\/\//i)
    expect(everything).toContain('wf-scan-failed')
  })

  it('refuses to write a secret-looking parameter or a URL with a password', async () => {
    const entry = {
      actor: 'scan',
      actorId: '1',
      actorRole: 'admin' as const,
      action: 'cancel',
      connectionId: null,
      connectionName: null,
      targetIds: [],
      parameters: {},
      outcome: 'failed' as const,
      message: null,
    }
    expect(() => assertAuditSafe({ ...entry, parameters: { writeUrl: 'x' } })).toThrow()
    await expect(
      recordAudit(pool, { ...entry, parameters: { password: 'hunter2' } }),
    ).rejects.toThrow(/secret/)
    const before = await count()
    await recordOutcome(pool, { ...entry, message: 'failed at postgres://u:hunter2@db/app' })
    const written = await pool.query<{ message: string }>(
      'SELECT message FROM audit_log ORDER BY id DESC LIMIT 1',
    )
    expect(written.rows[0]?.message).not.toContain('hunter2')
    expect(await count()).toBe(before + 1)
  })
})

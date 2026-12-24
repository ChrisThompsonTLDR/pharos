import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import { createDbosDatabase, type DbosDatabase, insertSchedules } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const refreshSeconds = 9

const pickled = Buffer.from([
  0x80,
  0x04,
  0x95,
  0x15,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0x7d,
  0x94,
  0x8c,
  0x08,
  ...Buffer.from('audience'),
  0x94,
  0x8c,
  0x03,
  ...Buffer.from('ops'),
  0x94,
  0x73,
  0x2e,
]).toString('base64')
const superjson = '{"json":{"audience":"ops"},"__dbos_serializer":"superjson"}'
const plainJson = '{"audience":"ops"}'
const bigJson = JSON.stringify({ blob: 'x'.repeat(300 * 1024) })

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }
type Listed = {
  name: string
  workflow: string
  cron: string
  status: string
  queue: string | null
  application: string | null
  automaticBackfill: boolean
  context: { format: string; bytes: number }
}

let store: TestDatabase
let server: Server
let admin: Signed
let viewer: Signed
const databases: DbosDatabase[] = []
const secrets: string[] = []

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

async function call(who: Signed | null, method: string, path: string, body?: unknown) {
  const response = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(who === null ? {} : { cookie: who.cookie, 'x-csrf-token': who.csrfToken }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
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
  return { status: response.status, text, json } satisfies Reply
}

async function connect(name: string, db: DbosDatabase): Promise<string> {
  const read = await db.makeRole('read')
  const write = await db.makeRole('write')
  secrets.push(read.password, write.password)
  const created = await call(admin, 'POST', '/api/connections', {
    name,
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(created.status).toBe(201)
  return String(created.json.id)
}

async function activate(who: Signed, id: string) {
  expect((await call(who, 'PUT', '/api/active-connection', { id })).status).toBe(200)
}

function schedulesOf(reply: Reply): Listed[] {
  return reply.json.schedules as Listed[]
}

async function database(version: number): Promise<DbosDatabase> {
  const created = await createDbosDatabase(version, { scheduleTable: true })
  databases.push(created)
  return created
}

beforeAll(async () => {
  store = await createDatabase()
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
    PHAROS_POLL_OVERVIEW_SECONDS: String(refreshSeconds),
    PHAROS_STATEMENT_TIMEOUT_SECONDS: '1',
  })
  const client = new pg.Client({ connectionString: store.url })
  await client.connect()
  try {
    await client.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
      'vera',
      await hashPassword(viewerPassword),
      'viewer',
    ])
  } finally {
    await client.end()
  }
  admin = await signIn('admin', adminPassword)
  viewer = await signIn('vera', viewerPassword)
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await Promise.all([store?.drop(), ...databases.map((db) => db.drop())])
})

describe('the schedules endpoint', () => {
  it('is refused without a session', async () => {
    expect((await call(null, 'GET', '/api/schedules')).status).toBe(401)
  })

  it('says so when no connection is active', async () => {
    const reply = await call(admin, 'GET', '/api/schedules')
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('no_active_connection')
  })

  it.each([125, 132])(
    'at schema %i lists a schedule of each language together',
    async (version) => {
      const db = await database(version)
      await db.admin((client) =>
        insertSchedules(client, [
          {
            name: 'orders-nightly-report',
            context: pickled,
            application: 'orders-python',
            queue: 'py-reports',
          },
          {
            name: 'billing-nightly-report',
            context: superjson,
            application: 'billing-typescript',
            status: 'PAUSED',
          },
          { name: 'portable-report', context: plainJson, workflow: 'portable' },
        ]),
      )
      await activate(admin, await connect(`schedules-${version}`, db))
      const reply = await call(admin, 'GET', '/api/schedules')
      expect(reply.status).toBe(200)
      expect(reply.json.refreshSeconds).toBe(refreshSeconds)
      expect(reply.json.capped).toBe(false)
      expect(reply.json.schemaVersion).toBe(version)
      expect(schedulesOf(reply)).toEqual([
        {
          name: 'billing-nightly-report',
          workflow: 'nightly_report',
          cron: '0 3 * * *',
          status: 'PAUSED',
          queue: null,
          application: 'billing-typescript',
          timezone: null,
          automaticBackfill: false,
          lastFiredAt: null,
          context: { format: 'superjson', bytes: superjson.length },
        },
        {
          name: 'orders-nightly-report',
          workflow: 'nightly_report',
          cron: '0 3 * * *',
          status: 'ACTIVE',
          queue: 'py-reports',
          application: 'orders-python',
          timezone: null,
          automaticBackfill: false,
          lastFiredAt: null,
          context: { format: 'pickle', bytes: pickled.length },
        },
        {
          name: 'portable-report',
          workflow: 'portable',
          cron: '0 3 * * *',
          status: 'ACTIVE',
          queue: null,
          application: null,
          timezone: null,
          automaticBackfill: false,
          lastFiredAt: null,
          context: { format: 'json', bytes: plainJson.length },
        },
      ])
    },
  )

  it('shows only the format and size of a context, never its text', async () => {
    const db = await database(132)
    await db.admin((client) =>
      insertSchedules(client, [
        { name: 'pickled', context: pickled },
        { name: 'wrapped', context: superjson },
        { name: 'huge', context: bigJson },
      ]),
    )
    await activate(admin, await connect('schedules-text', db))
    const reply = await call(admin, 'GET', '/api/schedules')
    expect(reply.status).toBe(200)
    expect(reply.text).not.toContain('audience')
    expect(reply.text).not.toContain(pickled)
    expect(reply.text).not.toContain('xxxxxxxx')
    expect(reply.text.length).toBeLessThan(5_000)
    const huge = schedulesOf(reply).find((s) => s.name === 'huge')
    expect(huge?.context).toEqual({ format: 'json', bytes: bigJson.length })
  })

  it('labels a plain JSON context with a nested serializer key as JSON, not superjson', async () => {
    const nested = '{"note":{"__dbos_serializer":"superjson"}}'
    const db = await database(132)
    await db.admin((client) =>
      insertSchedules(client, [
        { name: 'nested', context: nested },
        { name: 'real', context: superjson },
      ]),
    )
    await activate(admin, await connect('schedules-nested', db))
    const found = schedulesOf(await call(admin, 'GET', '/api/schedules'))
    expect(found.map((s) => [s.name, s.context.format])).toEqual([
      ['nested', 'json'],
      ['real', 'superjson'],
    ])
  })

  it('answers a read that runs past the timeout with a message that names no time range', async () => {
    const db = await database(132)
    await activate(admin, await connect('schedules-slow', db))
    const locker = new pg.Client({ connectionString: db.adminDatabaseUrl })
    await locker.connect()
    await locker.query('BEGIN')
    await locker.query('LOCK TABLE dbos.workflow_schedules IN ACCESS EXCLUSIVE MODE')
    try {
      const reply = await call(admin, 'GET', '/api/schedules')
      expect(reply.status).toBe(504)
      expect(reply.json.error).toBe('query_timeout')
      expect(String(reply.json.message)).toMatch(/1 second limit/)
      expect(String(reply.json.message)).not.toMatch(/time range/)
      expect(reply.json.schedules).toBeUndefined()
    } finally {
      await locker.query('ROLLBACK')
      await locker.end()
    }
  })

  it('lists nothing, with no error, for a database without schedules', async () => {
    const db = await database(132)
    await activate(admin, await connect('schedules-empty', db))
    const reply = await call(admin, 'GET', '/api/schedules')
    expect(reply.status).toBe(200)
    expect(schedulesOf(reply)).toEqual([])
  })

  it('lets a viewer read it', async () => {
    const db = await database(132)
    await db.admin((client) => insertSchedules(client, [{ name: 'only', context: plainJson }]))
    const id = await connect('schedules-viewer', db)
    await activate(viewer, id)
    const reply = await call(viewer, 'GET', '/api/schedules')
    expect(reply.status).toBe(200)
    expect(schedulesOf(reply).map((s) => s.name)).toEqual(['only'])
  })

  it('never returns a connection string or a password', async () => {
    const reply = await call(admin, 'GET', '/api/schedules')
    for (const secret of secrets) {
      expect(reply.text).not.toContain(secret)
    }
    expect(reply.text).not.toContain('postgres://')
  })

  it('refuses a database whose schema version is outside the window', async () => {
    const db = await database(132)
    await activate(admin, await connect('schedules-doomed', db))
    await db.setSchemaVersion(supportedSchemaVersions.max + 1)
    const reply = await call(admin, 'GET', '/api/schedules')
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('unsupported_schema_version')
    expect(reply.json.schedules).toBeUndefined()
  })
})

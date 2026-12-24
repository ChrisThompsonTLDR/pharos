import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import { createDbosDatabase, type DbosDatabase, insertSteps, insertWorkflows } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const base = Date.now() - 1_800_000

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }

let store: TestDatabase
let server: Server
let data: DbosDatabase
let doomed: DbosDatabase
let admin: Signed
let viewer: Signed
let doomedDropped = false
let dataConnection = ''
let doomedConnection = ''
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

async function activate(id: string) {
  expect((await call(admin, 'PUT', '/api/active-connection', { id })).status).toBe(200)
}

function listed(reply: Reply): { id: string; status: string }[] {
  return reply.json.workflows as { id: string; status: string }[]
}

beforeAll(async () => {
  store = await createDatabase()
  data = await createDbosDatabase(132, { workflowTables: true })
  doomed = await createDbosDatabase(132, { workflowTables: true })
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
    PHAROS_STATEMENT_TIMEOUT_SECONDS: '1',
    PHAROS_POOL_SIZE: '2',
    PHAROS_POLL_LIST_SECONDS: '7',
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
  await data.admin(async (c) => {
    await insertWorkflows(
      c,
      Array.from({ length: 120 }, (_, i) => ({
        id: `wf-${String(i).padStart(3, '0')}`,
        createdAt: base + i * 1_000,
        status: i % 10 === 0 ? 'ERROR' : 'SUCCESS',
        completedAt: base + i * 1_000 + 500,
      })),
    )
    await insertWorkflows(c, [
      { id: 'wf-old', createdAt: base - 30 * 86_400_000 },
      { id: 'wf-hour-old', createdAt: Date.now() - 2 * 3_600_000 },
    ])
    await insertSteps(c, [
      { workflowId: 'wf-119', functionId: 1, startedAt: base, completedAt: base + 40 },
    ])
  })
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await store?.drop()
  await data?.drop()
  if (!doomedDropped) {
    await doomed?.drop()
  }
})

describe('the workflow list endpoint', () => {
  it('is refused without a session', async () => {
    expect((await call(null, 'GET', '/api/workflows')).status).toBe(401)
  })

  it('says so when no connection is active', async () => {
    const reply = await call(admin, 'GET', '/api/workflows')
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('no_active_connection')
  })

  it('lists newest first with the exact total on the first page, and pages with the cursor it hands back', async () => {
    dataConnection = await connect('data', data)
    await activate(dataConnection)
    const first = await call(admin, 'GET', '/api/workflows?range=7d&total=1')
    expect(first.status).toBe(200)
    expect(first.json.pollSeconds).toBe(7)
    expect(first.json.total).toEqual({ count: 121, capped: false })
    const firstIds = listed(first).map((w) => w.id)
    expect(firstIds).toHaveLength(50)
    expect(firstIds[0]).toBe('wf-119')
    const steps = listed(first)[0] as unknown as { bars: unknown[] }
    expect(steps.bars).toEqual([{ state: 'completed', durationMs: 40, steps: 1 }])
    const next = first.json.next as { createdAt: number; workflowId: string }
    expect(next.workflowId).toBe(firstIds[49])

    const second = await call(
      admin,
      'GET',
      `/api/workflows?range=7d&after=${encodeURIComponent(`${next.createdAt}:${next.workflowId}`)}`,
    )
    expect(second.status).toBe(200)
    expect(second.json.total).toBeNull()
    const secondIds = listed(second).map((w) => w.id)
    expect(secondIds).toHaveLength(50)
    expect(secondIds[0]).toBe('wf-069')
    expect(secondIds.filter((id) => firstIds.includes(id))).toEqual([])
  })

  it('bounds the list and the total by the chosen range', async () => {
    const hour = await call(admin, 'GET', '/api/workflows?range=1h&total=1')
    expect(hour.json.total).toEqual({ count: 120, capped: false })
    const custom = await call(
      admin,
      'GET',
      `/api/workflows?range=custom&from=${base}&to=${base + 3_000}&total=1`,
    )
    expect(listed(custom).map((w) => w.id)).toEqual(['wf-002', 'wf-001', 'wf-000'])
    expect(custom.json.total).toEqual({ count: 3, capped: false })
    expect(custom.json.next).toBeNull()
  })

  it('lets a viewer read it', async () => {
    expect(
      (await call(viewer, 'PUT', '/api/active-connection', { id: dataConnection })).status,
    ).toBe(200)
    const reply = await call(viewer, 'GET', '/api/workflows')
    expect(reply.status).toBe(200)
    expect(listed(reply)).toHaveLength(50)
  })

  it('uses the as-of time of the first page for later pages, and refuses one that is stale or ahead', async () => {
    const first = await call(admin, 'GET', '/api/workflows?range=1h')
    const asOf = Number(first.json.asOfMs)
    const pinned = await call(admin, 'GET', `/api/workflows?range=1h&asOf=${asOf - 5_000}`)
    expect(pinned.status).toBe(200)
    expect(pinned.json.asOfMs).toBe(asOf - 5_000)
    for (const bad of [asOf - 2 * 3_600_000, asOf + 10 * 60_000, 'x', '0']) {
      const reply = await call(admin, 'GET', `/api/workflows?range=1h&asOf=${bad}`)
      expect(reply.status, String(bad)).toBe(400)
    }
  })

  it.each([
    ['range=all'],
    ['range=custom'],
    ['range=custom&from=5&to=1'],
    ['range=24h&from=1'],
    ['after=nonsense'],
  ])('refuses %s as a bad request', async (query) => {
    const reply = await call(admin, 'GET', `/api/workflows?${query}`)
    expect(reply.status).toBe(400)
    expect(reply.json.error).toBe('bad_request')
  })

  it('never returns a connection string or a password', async () => {
    const reply = await call(admin, 'GET', '/api/workflows?total=1')
    for (const secret of secrets) {
      expect(reply.text).not.toContain(secret)
    }
    expect(reply.text).not.toContain('postgres://')
  })

  it('answers a query that runs past the timeout with the narrower-range message, once, and no list', async () => {
    const locker = new pg.Client({ connectionString: data.adminDatabaseUrl })
    await locker.connect()
    await locker.query('BEGIN')
    await locker.query('LOCK TABLE dbos.workflow_status IN ACCESS EXCLUSIVE MODE')
    try {
      const started = Date.now()
      const reply = await call(admin, 'GET', '/api/workflows?total=1')
      const elapsed = Date.now() - started
      expect(reply.status).toBe(504)
      expect(reply.json.error).toBe('query_timeout')
      expect(String(reply.json.message)).toMatch(/narrower time range/)
      expect(reply.json.workflows).toBeUndefined()
      expect(reply.json.total).toBeUndefined()
      expect(elapsed).toBeLessThan(3_000)
    } finally {
      await locker.query('ROLLBACK')
      await locker.end()
    }
    expect((await call(admin, 'GET', '/api/workflows')).status).toBe(200)
  })

  it('refuses a database whose schema version is outside the window', async () => {
    doomedConnection = await connect('doomed', doomed)
    await activate(doomedConnection)
    await doomed.setSchemaVersion(supportedSchemaVersions.max + 1)
    const reply = await call(admin, 'GET', '/api/workflows')
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('unsupported_schema_version')
    expect(String(reply.json.message)).toContain(
      `unsupported schema version ${supportedSchemaVersions.max + 1}`,
    )
    await activate(dataConnection)
  })

  it('reports an unreachable database with a reason, not a stack', async () => {
    await doomed.setSchemaVersion(132)
    await activate(doomedConnection)
    await doomed.drop()
    doomedDropped = true
    const reply = await call(admin, 'GET', '/api/workflows')
    expect(reply.status).toBe(502)
    expect(reply.json.error).toBe('database_unreachable')
    expect(reply.text).not.toMatch(/at \w+ \(/)
    await activate(dataConnection)
  })
})

describe('pools follow the connection', () => {
  async function openConnections(role: string): Promise<number> {
    const rows = await data.admin((c) =>
      c.query<{ n: string }>('SELECT count(*) AS n FROM pg_stat_activity WHERE usename = $1', [
        role,
      ]),
    )
    return Number(rows.rows[0]?.n)
  }

  it('closes the pool of the old read url when it is changed, and of the current one when the connection is deleted', async () => {
    const first = await data.makeRole('read')
    const second = await data.makeRole('read')
    const write = await data.makeRole('write')
    const made = await call(admin, 'POST', '/api/connections', {
      name: 'pooled',
      readUrl: first.url,
      writeUrl: write.url,
    })
    expect(made.status).toBe(201)
    const id = String(made.json.id)
    await activate(id)
    expect((await call(admin, 'GET', '/api/workflows')).status).toBe(200)
    expect(await openConnections(first.name)).toBeGreaterThan(0)

    const changed = await call(admin, 'PUT', `/api/connections/${id}`, { readUrl: second.url })
    expect(changed.status).toBe(200)
    expect(await openConnections(first.name)).toBe(0)
    expect((await call(admin, 'GET', '/api/workflows')).status).toBe(200)
    expect(await openConnections(second.name)).toBeGreaterThan(0)

    expect((await call(admin, 'DELETE', `/api/connections/${id}`)).status).toBe(200)
    expect(await openConnections(second.name)).toBe(0)
    await activate(dataConnection)
  })
})

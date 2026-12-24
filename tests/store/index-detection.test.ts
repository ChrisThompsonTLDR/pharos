import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDbosDatabase, type DbosDatabase, insertWorkflows } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const hour = 3_600_000

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; json: Record<string, unknown> }

let store: TestDatabase
let server: Server
let data: DbosDatabase
let admin: Signed
let viewer: Signed

async function signIn(base: string, username: string, password: string): Promise<Signed> {
  const csrf = await fetch(`${base}/api/auth/csrf`)
  const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const response = await fetch(`${base}/api/auth/login`, {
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
  who: Signed,
  method: string,
  path: string,
  body?: unknown,
): Promise<Reply> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      cookie: who.cookie,
      'x-csrf-token': who.csrfToken,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
  const text = await response.text()
  return { status: response.status, json: text === '' ? {} : JSON.parse(text) }
}

const call = (who: Signed, method: string, path: string, body?: unknown) =>
  callOn(server.baseUrl, who, method, path, body)

type Applied = {
  fromMs: number
  toMs: number
  limitedBy: string[]
  liftedBy: string[]
  bounded: boolean
}
const applied = (reply: Reply) => reply.json.applied as Applied
const ids = (reply: Reply) => (reply.json.workflows as { id: string }[]).map((w) => w.id)

async function connect(
  base: string,
  who: Signed,
  database: DbosDatabase,
  name: string,
): Promise<void> {
  const read = await database.makeRole('read')
  const write = await database.makeRole('write')
  const created = await callOn(base, who, 'POST', '/api/connections', {
    name,
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(created.status).toBe(201)
  const id = String(created.json.id)
  expect((await callOn(base, who, 'PUT', '/api/active-connection', { id })).status).toBe(200)
}

async function seed(database: DbosDatabase): Promise<void> {
  const now = Date.now()
  await database.admin((c) =>
    insertWorkflows(c, [
      { id: 'new-a', createdAt: now - 10 * 60_000, name: 'checkout', user: 'ann', executor: 'e1' },
      { id: 'new-b', createdAt: now - 20 * 60_000, name: 'refund', user: null, executor: 'e2' },
      { id: 'old-a', createdAt: now - 30 * hour, name: 'checkout', user: 'ann', executor: 'e1' },
      { id: 'old-b', createdAt: now - 40 * hour, name: 'legacy', user: 'bob', executor: 'e1' },
    ]),
  )
}

async function sql(database: DbosDatabase, text: string): Promise<void> {
  await database.admin(async (c) => {
    await c.query(text)
  })
}

const equalityOnName =
  "SELECT workflow_uuid FROM dbos.workflow_status WHERE name = ANY(ARRAY['checkout']::text[]) AND created_at >= 0 AND created_at < 9999999999999"

async function planFor(statement: string): Promise<string> {
  return data.admin(async (c) => {
    await c.query('BEGIN')
    try {
      await c.query('DROP INDEX dbos.idx_workflow_status_created_at')
      await c.query('SET LOCAL enable_seqscan = off')
      const plan = await c.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${statement}`)
      return plan.rows.map((row) => row['QUERY PLAN']).join('\n')
    } finally {
      await c.query('ROLLBACK')
    }
  })
}

const wideName = '/api/workflows?range=7d&total=1&name=checkout'
const recheck = (who: Signed = viewer) => call(who, 'POST', '/api/index-coverage/recheck')

beforeAll(async () => {
  store = await createDatabase()
  data = await createDbosDatabase(132, { workflowTables: true })
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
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
  admin = await signIn(server.baseUrl, 'admin', adminPassword)
  viewer = await signIn(server.baseUrl, 'vera', viewerPassword)
  await connect(server.baseUrl, admin, data, 'indexes')
  expect(
    (await call(viewer, 'PUT', '/api/active-connection', { id: await activeId() })).status,
  ).toBe(200)
  await seed(data)
}, 120_000)

async function activeId(): Promise<string> {
  const listed = await call(admin, 'GET', '/api/connections')
  return String((listed.json as { activeId: string }).activeId)
}

afterAll(async () => {
  await server?.stop()
  await store?.drop()
  await data?.drop()
})

describe('index detection over the real catalog, read through the read-only role', () => {
  it('keeps the row bound while no matching index exists', async () => {
    const reply = await call(viewer, 'GET', wideName)
    expect(ids(reply)).toEqual(['new-a', 'old-a'])
    expect(applied(reply)).toMatchObject({ limitedBy: ['name'], liftedBy: [], bounded: true })
  })

  it('lifts the bound for the column once its (column, creation time) index exists and is rechecked', async () => {
    await sql(data, 'CREATE INDEX t26_by_name ON dbos.workflow_status (name, created_at DESC)')
    const answer = await recheck()
    expect(answer.status).toBe(200)
    expect((answer.json.coverage as Record<string, string>).name).toBe('full')
    const reply = await call(viewer, 'GET', wideName)
    expect(ids(reply)).toEqual(['new-a', 'old-a'])
    expect(applied(reply)).toMatchObject({ limitedBy: [], liftedBy: ['name'], bounded: false })
    expect(reply.json.total).toEqual({ count: 2, capped: false })
  })

  it('lifts it for every range, custom ones included, and for the facets', async () => {
    const now = Date.now()
    const custom = await call(
      viewer,
      'GET',
      `/api/workflows?range=custom&from=${now - 50 * hour}&to=${now}&name=checkout`,
    )
    expect(ids(custom)).toEqual(['new-a', 'old-a'])
    expect(applied(custom).bounded).toBe(false)
    const facets = await call(viewer, 'GET', '/api/workflow-facets?range=7d&name=checkout')
    expect(facets.json.applied).toMatchObject({
      limitedBy: [],
      liftedBy: ['name'],
      bounded: false,
    })
  })

  it('keeps the limit for the other columns while only one has an index', async () => {
    const reply = await call(viewer, 'GET', '/api/workflows?range=7d&executor=e1')
    expect(applied(reply)).toMatchObject({ limitedBy: ['executor'], bounded: true })
  })

  it('restores the bound when the index is dropped and rechecked', async () => {
    await sql(data, 'DROP INDEX dbos.t26_by_name')
    const answer = await recheck()
    expect((answer.json.coverage as Record<string, string>).name).toBe('none')
    const reply = await call(viewer, 'GET', wideName)
    expect(ids(reply)).toEqual(['new-a', 'old-a'])
    expect(applied(reply)).toMatchObject({ limitedBy: ['name'], bounded: true })
  })

  it('recognizes the index by its columns whatever it is called and whichever way it sorts', async () => {
    await sql(
      data,
      'CREATE INDEX "an index with a very different name" ON dbos.workflow_status (executor_id, created_at)',
    )
    await recheck()
    const reply = await call(viewer, 'GET', '/api/workflows?range=7d&executor=e1')
    expect(applied(reply)).toMatchObject({ limitedBy: [], liftedBy: ['executor'], bounded: false })
    await sql(data, 'DROP INDEX dbos."an index with a very different name"')
    await recheck()
  })

  it('does not take an index on the wrong columns or in the wrong order', async () => {
    await sql(data, 'CREATE INDEX t26_wrong_order ON dbos.workflow_status (created_at, name)')
    await sql(data, 'CREATE INDEX t26_one_column ON dbos.workflow_status (application_version)')
    const answer = await recheck()
    expect(answer.json.coverage).toEqual({
      name: 'none',
      applicationVersion: 'none',
      executor: 'none',
      user: 'none',
    })
    await sql(data, 'DROP INDEX dbos.t26_wrong_order, dbos.t26_one_column')
  })

  it('does not take an index that is present but not valid', async () => {
    await sql(
      data,
      `INSERT INTO dbos.workflow_status (workflow_uuid, status, name, created_at, updated_at, application_version, executor_id)
       VALUES ('dup-1', 'SUCCESS', 'dup', 5, 5, 'v1', 'dup-exec'), ('dup-2', 'SUCCESS', 'dup', 5, 5, 'v1', 'dup-exec')`,
    )
    await expect(
      sql(
        data,
        'CREATE UNIQUE INDEX CONCURRENTLY t26_invalid ON dbos.workflow_status (application_version, created_at)',
      ),
    ).rejects.toThrow(/could not create unique index/)
    const left = await data.admin(async (c) => {
      const result = await c.query<{ valid: boolean }>(
        `SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'dbos.t26_invalid'::regclass`,
      )
      return result.rows
    })
    expect(left).toEqual([{ valid: false }])
    const answer = await recheck()
    expect((answer.json.coverage as Record<string, string>).applicationVersion).toBe('none')
    const reply = await call(viewer, 'GET', '/api/workflows?range=7d&version=v1')
    expect(applied(reply)).toMatchObject({ limitedBy: ['applicationVersion'], bounded: true })
    await sql(data, 'DROP INDEX dbos.t26_invalid')
    await sql(data, "DELETE FROM dbos.workflow_status WHERE workflow_uuid IN ('dup-1', 'dup-2')")
  })

  it('takes the recipe partial index for values that are set, but not for "(not set)"', async () => {
    await sql(
      data,
      'CREATE INDEX t26_user ON dbos.workflow_status (authenticated_user, created_at DESC) WHERE authenticated_user IS NOT NULL',
    )
    await recheck()
    const set = await call(viewer, 'GET', '/api/workflows?range=7d&user=ann')
    expect(ids(set)).toEqual(['new-a', 'old-a'])
    expect(applied(set)).toMatchObject({ limitedBy: [], liftedBy: ['user'], bounded: false })
    const unset = await call(viewer, 'GET', '/api/workflows?range=7d&unset=user')
    expect(applied(unset)).toMatchObject({ limitedBy: ['user'], bounded: true })
    const both = await call(viewer, 'GET', '/api/workflows?range=7d&user=ann&unset=user')
    expect(applied(both)).toMatchObject({ limitedBy: ['user'], bounded: true })
    await sql(data, 'DROP INDEX dbos.t26_user')
    await recheck()
  })

  it('does not take an index with another collation, which cannot serve an equality', async () => {
    await sql(data, 'CREATE INDEX t26_c ON dbos.workflow_status (name COLLATE "C", created_at)')
    const answer = await recheck()
    expect((answer.json.coverage as Record<string, string>).name).toBe('none')
    expect(await planFor(equalityOnName)).not.toMatch(/Index Cond:[^\n]*name = ANY/)
    await sql(data, 'DROP INDEX dbos.t26_c')
  })

  it('takes a text_pattern_ops index, which the planner does use for the equality', async () => {
    await sql(
      data,
      'CREATE INDEX t26_pattern ON dbos.workflow_status (name text_pattern_ops, created_at)',
    )
    const answer = await recheck()
    expect((answer.json.coverage as Record<string, string>).name).toBe('full')
    expect(await planFor(equalityOnName)).toContain('t26_pattern')
    await sql(data, 'DROP INDEX dbos.t26_pattern')
    await recheck()
  })

  it('takes only an index the planner really uses for the filter the list runs', async () => {
    await sql(data, 'CREATE INDEX t26_plan ON dbos.workflow_status (name, created_at DESC)')
    const answer = await recheck()
    expect((answer.json.coverage as Record<string, string>).name).toBe('full')
    expect(await planFor(equalityOnName)).toContain('t26_plan')
    await sql(data, 'DROP INDEX dbos.t26_plan')
    await recheck()
  })

  it('does not take a partial index whose condition does not cover the filter', async () => {
    await sql(
      data,
      "CREATE INDEX t26_errors ON dbos.workflow_status (name, created_at) WHERE status = 'ERROR'",
    )
    const answer = await recheck()
    expect((answer.json.coverage as Record<string, string>).name).toBe('none')
    await sql(data, 'DROP INDEX dbos.t26_errors')
  })

  it('does not change what the status and queue filters do: they never narrow', async () => {
    const reply = await call(viewer, 'GET', '/api/workflows?range=7d&status=SUCCESS&queue=q')
    expect(applied(reply)).toMatchObject({ limitedBy: [], liftedBy: [], bounded: false })
  })

  it('never writes to the database: the read-only role keeps its grants and the catalog is unchanged', async () => {
    const before = await data.fingerprint()
    await recheck()
    expect(await data.fingerprint()).toBe(before)
  })

  it('lets a viewer recheck, and refuses a request with no session', async () => {
    expect((await recheck(viewer)).status).toBe(200)
    const anonymous = await fetch(`${server.baseUrl}/api/index-coverage/recheck`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    })
    expect(anonymous.status).toBe(401)
  })
})

describe('when detection runs', () => {
  it.each([
    ['separate read-only and write URLs', false],
    ['one URL for both', true],
  ])(
    'runs when a connection is saved, and later requests use that reading (%s)',
    async (_label, single) => {
      const later = await createDbosDatabase(132, { workflowTables: true })
      try {
        await sql(later, 'CREATE INDEX t26_saved ON dbos.workflow_status (name, created_at DESC)')
        await seed(later)
        if (single) {
          const both = await later.makeRole('both')
          const created = await call(admin, 'POST', '/api/connections', {
            name: 'saved-single',
            writeUrl: both.url,
          })
          expect(created.status).toBe(201)
          await call(admin, 'PUT', '/api/active-connection', { id: String(created.json.id) })
        } else {
          await connect(server.baseUrl, admin, later, 'saved-with-index')
        }
        await sql(later, 'DROP INDEX dbos.t26_saved')
        const reply = await call(admin, 'GET', wideName)
        expect(applied(reply)).toMatchObject({ limitedBy: [], liftedBy: ['name'], bounded: false })
        expect(ids(reply)).toEqual(['new-a', 'old-a'])
        const again = await recheck(admin)
        expect((again.json.coverage as Record<string, string>).name).toBe('none')
        expect(applied(await call(admin, 'GET', wideName)).limitedBy).toEqual(['name'])
      } finally {
        await call(admin, 'PUT', '/api/active-connection', { id: await firstConnectionId() })
        await later.drop()
      }
    },
  )

  it('refuses to save a connection whose index catalog cannot be read, with the reason', async () => {
    const closed = await createDbosDatabase(132, { workflowTables: true })
    try {
      await sql(closed, 'REVOKE SELECT ON pg_catalog.pg_index FROM PUBLIC')
      const read = await closed.makeRole('read')
      const write = await closed.makeRole('write')
      const refused = await call(admin, 'POST', '/api/connections', {
        name: 'catalog-closed',
        readUrl: read.url,
        writeUrl: write.url,
      })
      expect(refused.status).toBe(422)
      expect(refused.json.error).toBe('connection_check_failed')
      const failures = refused.json.failures as { name: string; message: string }[]
      expect(failures).toHaveLength(1)
      expect(failures[0]?.name).toBe('check-failed')
      expect(failures[0]?.message).toContain('index catalog unreadable')
      const listed = await call(admin, 'GET', '/api/connections')
      const names = (listed.json as { connections: { name: string }[] }).connections.map(
        (c) => c.name,
      )
      expect(names).not.toContain('catalog-closed')
    } finally {
      await closed.drop()
    }
  })

  it('refreshes on its own schedule, without a recheck', async () => {
    const scheduled = await createDbosDatabase(132, { workflowTables: true })
    const quick = await startServer({
      PHAROS_STORE_URL: store.url,
      PHAROS_AUTH_MODE: 'local',
      PHAROS_ADMIN_USERNAME: 'admin',
      PHAROS_ADMIN_PASSWORD: adminPassword,
      PHAROS_INDEX_RECHECK_SECONDS: '1',
    })
    try {
      const who = await signIn(quick.baseUrl, 'admin', adminPassword)
      await seed(scheduled)
      await connect(quick.baseUrl, who, scheduled, 'scheduled')
      const before = await callOn(quick.baseUrl, who, 'GET', wideName)
      expect(applied(before)).toMatchObject({ limitedBy: ['name'], bounded: true })
      await sql(scheduled, 'CREATE INDEX ON dbos.workflow_status (name, created_at DESC)')
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      const after = await callOn(quick.baseUrl, who, 'GET', wideName)
      expect(applied(after)).toMatchObject({ limitedBy: [], liftedBy: ['name'], bounded: false })
    } finally {
      await quick.stop()
      await scheduled.drop()
    }
  })
})

async function firstConnectionId(): Promise<string> {
  const listed = await call(admin, 'GET', '/api/connections')
  const connections = (listed.json as { connections: { id: string; name: string }[] }).connections
  const first = connections.find((c) => c.name === 'indexes')
  if (first === undefined) {
    throw new Error('the first connection is missing')
  }
  return first.id
}

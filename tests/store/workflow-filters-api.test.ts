import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDbosDatabase, type DbosDatabase, insertWorkflows } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const hour = 3_600_000
const scanRows = 5

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; json: Record<string, unknown> }
type Outcome =
  | {
      state: 'ok'
      values: { value: string | null; count: number; capped: boolean }[]
      more: boolean
      scanned: number
      approximate: boolean
    }
  | { state: 'failed'; error: string; message: string }

let store: TestDatabase
let server: Server
let data: DbosDatabase
let admin: Signed
let viewer: Signed
let readRole: { name: string }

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

async function call(who: Signed, method: string, path: string, body?: unknown): Promise<Reply> {
  const response = await fetch(`${server.baseUrl}${path}`, {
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

const ids = (reply: Reply) => (reply.json.workflows as { id: string }[]).map((w) => w.id)
const facet = (reply: Reply, field: string) =>
  (reply.json.facets as Record<string, Outcome>)[field] as Outcome
const applied = (reply: Reply) =>
  reply.json.applied as {
    fromMs: number
    toMs: number
    limitedBy: string[]
    bounded: boolean
    scanRows: number
    scanCut: boolean | null
    scanSince: number | null
  }

beforeAll(async () => {
  store = await createDatabase()
  data = await createDbosDatabase(132, { workflowTables: true })
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
    PHAROS_SCAN_ROWS: String(scanRows),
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
  const read = await data.makeRole('read')
  readRole = read
  const write = await data.makeRole('write')
  const created = await call(admin, 'POST', '/api/connections', {
    name: 'filters',
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(created.status).toBe(201)
  const id = String(created.json.id)
  expect((await call(admin, 'PUT', '/api/active-connection', { id })).status).toBe(200)
  expect((await call(viewer, 'PUT', '/api/active-connection', { id })).status).toBe(200)
  const now = Date.now()
  await data.admin((c) =>
    insertWorkflows(c, [
      { id: 'new-a', createdAt: now - 10 * 60_000, name: 'checkout', status: 'ERROR', user: 'ann' },
      { id: 'new-b', createdAt: now - 20 * 60_000, name: 'refund', status: 'SUCCESS', user: 'bob' },
      {
        id: 'new-c',
        createdAt: now - 30 * 60_000,
        name: 'checkout',
        status: 'SUCCESS',
        version: 'v2',
      },
      { id: 'new-d', createdAt: now - 40 * 60_000, name: 'sdk', status: 'SUCCESS', user: '' },
      {
        id: 'old-a',
        createdAt: now - 30 * hour,
        name: 'checkout',
        status: 'ERROR',
        application: 'billing',
      },
      { id: 'old-b', createdAt: now - 40 * hour, name: 'legacy', status: 'ERROR' },
    ]),
  )
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await store?.drop()
  await data?.drop()
})

const pairs = (outcome: Outcome) =>
  outcome.state === 'ok'
    ? outcome.values.map((v) => [v.value, v.count])
    : (() => {
        throw new Error(`the facet failed: ${outcome.message}`)
      })()

describe('filters over the list endpoint', () => {
  it('answers with the list and the total, and carries no facets', async () => {
    const reply = await call(admin, 'GET', '/api/workflows?range=24h&total=1')
    expect(reply.status).toBe(200)
    expect(ids(reply)).toEqual(['new-a', 'new-b', 'new-c', 'new-d'])
    expect(reply.json.total).toEqual({ count: 4, capped: false })
    expect(reply.json.facets).toBeUndefined()
    expect(applied(reply)).toMatchObject({ limitedBy: [], bounded: false })
  })

  it('matches any value inside a facet and all facets together', async () => {
    const reply = await call(
      admin,
      'GET',
      '/api/workflows?range=24h&total=1&status=ERROR&status=SUCCESS&name=checkout&version=v2',
    )
    expect(ids(reply)).toEqual(['new-c'])
    expect(reply.json.total).toEqual({ count: 1, capped: false })
  })

  it('filters on the empty string a TypeScript application writes, on unset, and on both', async () => {
    const empty = await call(admin, 'GET', '/api/workflows?range=24h&total=1&user=')
    expect(ids(empty)).toEqual(['new-d'])
    const unset = await call(admin, 'GET', '/api/workflows?range=24h&total=1&unset=user')
    expect(ids(unset)).toEqual(['new-c'])
    const both = await call(admin, 'GET', '/api/workflows?range=24h&total=1&user=&unset=user')
    expect(ids(both)).toEqual(['new-c', 'new-d'])
    expect(both.json.total).toEqual({ count: 2, capped: false })
  })

  it('bounds the scan to the newest rows for a column without an index, keeps the range as chosen, and says which column and how far back the bound reaches', async () => {
    const wide = await call(admin, 'GET', '/api/workflows?range=7d&total=1&name=checkout')
    expect(ids(wide)).toEqual(['new-a', 'new-c', 'old-a'])
    expect(wide.json.total).toEqual({ count: 3, capped: false })
    expect(applied(wide)).toMatchObject({
      limitedBy: ['name'],
      bounded: true,
      scanRows,
      scanCut: true,
    })
    expect(applied(wide).toMs - applied(wide).fromMs).toBe(7 * 24 * hour)
    const since = applied(wide).scanSince
    expect(since).toBeGreaterThan(Date.now() - 31 * hour)
    expect(since).toBeLessThan(Date.now() - 29 * hour)

    const whole = await call(admin, 'GET', '/api/workflows?range=24h&total=1&name=checkout')
    expect(ids(whole)).toEqual(['new-a', 'new-c'])
    expect(applied(whole)).toMatchObject({ bounded: true, scanCut: false, scanSince: null })

    const hidden = await call(admin, 'GET', '/api/workflows?range=7d&total=1&name=legacy')
    expect(ids(hidden)).toEqual([])
    expect(hidden.json.total).toEqual({ count: 0, capped: false })

    const everything = await call(admin, 'GET', '/api/workflows?range=7d&total=1')
    expect(everything.json.total).toEqual({ count: 6, capped: false })
    expect(applied(everything)).toMatchObject({ bounded: false, scanCut: null, scanSince: null })
  })

  it('does not bound for status and queue, which have an index', async () => {
    const reply = await call(admin, 'GET', '/api/workflows?range=7d&total=1&status=ERROR')
    expect(ids(reply)).toEqual(['new-a', 'old-a', 'old-b'])
    expect(applied(reply)).toMatchObject({ limitedBy: [], bounded: false })
  })

  it('bounds a custom range by rows and keeps its dates', async () => {
    const now = Date.now()
    const reply = await call(
      admin,
      'GET',
      `/api/workflows?range=custom&from=${now - 50 * hour}&to=${now}&total=1&executor=exec-1`,
    )
    expect(applied(reply)).toMatchObject({ limitedBy: ['executor'], bounded: true, toMs: now })
    expect(applied(reply).fromMs).toBe(now - 50 * hour)
    expect(reply.json.total).toEqual({ count: scanRows, capped: false })
  })

  it('refuses a bad filter value', async () => {
    for (const query of ['name=a%00b', 'unset=created_at', `user=${'x'.repeat(1_025)}`]) {
      const reply = await call(admin, 'GET', `/api/workflows?range=24h&${query}`)
      expect(reply.status).toBe(400)
      expect(reply.json.error).toBe('bad_request')
    }
  })
})

describe('the facets endpoint', () => {
  it('counts every facet inside the range, with the empty string and unset as values of their own', async () => {
    const reply = await call(admin, 'GET', '/api/workflow-facets?range=24h')
    expect(reply.status).toBe(200)
    expect(pairs(facet(reply, 'name'))).toEqual([
      ['checkout', 2],
      ['refund', 1],
      ['sdk', 1],
    ])
    expect(pairs(facet(reply, 'user'))).toEqual([
      ['', 1],
      ['ann', 1],
      ['bob', 1],
      [null, 1],
    ])
    expect(facet(reply, 'user')).toMatchObject({ approximate: false, more: false, scanned: 4 })
    expect(applied(reply)).toMatchObject({ limitedBy: [], bounded: false })
    expect(reply.json.refreshSeconds).toBe(30)
  })

  it('counts a facet with every other filter applied but not its own', async () => {
    const reply = await call(
      admin,
      'GET',
      '/api/workflow-facets?range=24h&status=ERROR&status=SUCCESS&name=checkout&version=v2',
    )
    expect(pairs(facet(reply, 'status'))).toEqual([['SUCCESS', 1]])
    expect(pairs(facet(reply, 'name'))).toEqual([['checkout', 1]])
    expect(pairs(facet(reply, 'applicationVersion'))).toEqual([
      ['v1', 1],
      ['v2', 1],
    ])
  })

  it('lists the applications whatever else is chosen', async () => {
    const reply = await call(
      admin,
      'GET',
      '/api/workflow-facets?range=7d&name=checkout&status=ERROR',
    )
    const apps = reply.json.applications as Outcome
    expect(
      pairs(apps)
        .map(([name]) => name)
        .sort(),
    ).toEqual(['billing', 'shop'])
    expect(applied(reply)).toMatchObject({ limitedBy: ['name'], bounded: true })
  })

  it('expands one facet to all its values', async () => {
    const closed = await call(admin, 'GET', '/api/workflow-facets?range=7d')
    expect(facet(closed, 'name')).toMatchObject({ more: false })
    const reply = await call(admin, 'GET', '/api/workflow-facets?range=7d&expand=name')
    expect(pairs(facet(reply, 'name')).map(([v]) => v)).toHaveLength(3)
  })

  it('serves an identical request from the shared 15 second cache instead of scanning again', async () => {
    const now = Date.now()
    const query = `/api/workflow-facets?range=custom&from=${now - 3 * hour}&to=${now + hour}`
    const first = await call(admin, 'GET', query)
    const before = pairs(facet(first, 'name'))
    await data.admin((c) =>
      insertWorkflows(c, [{ id: 'cache-probe', createdAt: now - 60_000, name: 'cache-probe' }]),
    )
    const second = await call(admin, 'GET', query)
    expect(pairs(facet(second, 'name'))).toEqual(before)
    await data.admin((c) =>
      c.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = 'cache-probe'"),
    )
  })

  it('refuses a bad range, filter or facet name', async () => {
    for (const query of ['range=forever', 'name=a%00b', 'expand=created_at']) {
      const reply = await call(admin, 'GET', `/api/workflow-facets?${query}`)
      expect(reply.status).toBe(400)
      expect(reply.json.error).toBe('bad_request')
    }
  })

  it('lets a viewer read facets', async () => {
    const reply = await call(viewer, 'GET', '/api/workflow-facets?range=24h')
    expect(reply.status).toBe(200)
    expect(pairs(facet(reply, 'status')).length).toBeGreaterThan(0)
  })

  it('reports a facet that cannot be read on its own, while the list and the other facets still answer', async () => {
    await data.admin(async (c) => {
      const columns = await c.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'dbos' AND table_name = 'workflow_status'
            AND column_name <> 'authenticated_user'`,
      )
      const list = columns.rows.map((r) => `"${r.column_name}"`).join(', ')
      await c.query(`REVOKE SELECT ON dbos.workflow_status FROM ${readRole.name}`)
      await c.query(`GRANT SELECT (${list}) ON dbos.workflow_status TO ${readRole.name}`)
    })
    const facets = await call(admin, 'GET', '/api/workflow-facets?range=1h')
    expect(facets.status).toBe(200)
    const user = facet(facets, 'user')
    expect(user.state).toBe('failed')
    expect(user).toMatchObject({ error: 'permission_denied' })
    expect(user.state === 'failed' && user.message).toMatch(/cannot read the user column/)
    for (const field of ['status', 'queue', 'applicationVersion', 'executor']) {
      expect(facet(facets, field).state, field).toBe('ok')
    }
    expect((facets.json.applications as Outcome).state).toBe('ok')
    expect(pairs(facet(facets, 'name'))).toEqual([
      ['checkout', 2],
      ['refund', 1],
      ['sdk', 1],
    ])
    const list = await call(admin, 'GET', '/api/workflows?range=1h&total=1')
    expect(list.status).toBe(200)
    expect(list.json.total).toEqual({ count: 4, capped: false })
  })

  it('names the column when a filter on the unreadable column fails the whole rail', async () => {
    const facets = await call(admin, 'GET', '/api/workflow-facets?range=1h&user=someone')
    expect(facets.status).toBe(200)
    for (const field of ['status', 'queue', 'user']) {
      const outcome = facet(facets, field)
      expect(outcome, field).toMatchObject({ state: 'failed', error: 'permission_denied' })
      expect(outcome.state === 'failed' && outcome.message, field).toMatch(
        /filter on the user column cannot be applied/,
      )
    }
  })
})

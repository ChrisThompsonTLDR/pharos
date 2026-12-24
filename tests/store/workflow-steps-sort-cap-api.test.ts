import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDbosDatabase, type DbosDatabase, insertWorkflows } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const configuredCap = 10_000
const appliedCap = 1_000

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; json: Record<string, unknown> }
type Applied = { sort: { field: string; direction: string; cap: number } | null }

let store: TestDatabase
let server: Server
let data: DbosDatabase
let admin: Signed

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

async function call(method: string, path: string, body?: unknown): Promise<Reply> {
  const response = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      cookie: admin.cookie,
      'x-csrf-token': admin.csrfToken,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
  const text = await response.text()
  return { status: response.status, json: text === '' ? {} : JSON.parse(text) }
}

beforeAll(async () => {
  store = await createDatabase()
  data = await createDbosDatabase(132, { workflowTables: true })
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
    PHAROS_STATEMENT_TIMEOUT_SECONDS: '5',
    PHAROS_POOL_SIZE: '2',
    PHAROS_SORT_CAP: String(configuredCap),
  })
  admin = await signIn('admin', adminPassword)
  const now = Date.now()
  await data.admin((client) =>
    insertWorkflows(
      client,
      Array.from({ length: 5 }, (_, i) => ({
        id: `step-${i}`,
        createdAt: now - 10 * 60_000 + i * 1_000,
        name: 'steps-sort',
      })),
    ),
  )
  const read = await data.makeRole('read')
  const write = await data.makeRole('write')
  const created = await call('POST', '/api/connections', {
    name: 'data',
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(created.status).toBe(201)
  expect((await call('PUT', '/api/active-connection', { id: created.json.id })).status).toBe(200)
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await store?.drop()
  await data?.drop()
})

describe('the step count sort cap through the list endpoint with a configured cap of 10,000', () => {
  it('applies the step count cap of 1,000, and the configured cap to every other sort', async () => {
    const steps = await call('GET', '/api/workflows?range=24h&sort=steps')
    expect(steps.status).toBe(200)
    expect((steps.json.applied as Applied).sort).toEqual({
      field: 'steps',
      direction: 'desc',
      cap: appliedCap,
    })
    const name = await call('GET', '/api/workflows?range=24h&sort=name')
    expect((name.json.applied as Applied).sort).toEqual({
      field: 'name',
      direction: 'asc',
      cap: configuredCap,
    })
  })

  it('accepts after=999 and refuses after=1000 for a step count sort, while a name sort accepts it', async () => {
    const last = await call('GET', `/api/workflows?range=24h&sort=steps&after=${appliedCap - 1}`)
    expect(last.status).toBe(200)
    const refused = await call('GET', `/api/workflows?range=24h&sort=steps&after=${appliedCap}`)
    expect(refused.status).toBe(400)
    expect(refused.json.error).toBe('bad_request')
    expect(refused.json.message).toContain(`sort cap of ${appliedCap}`)
    const name = await call('GET', `/api/workflows?range=24h&sort=name&after=${appliedCap}`)
    expect(name.status).toBe(200)
  })
})

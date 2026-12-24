import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDbosDatabase, type DbosDatabase, insertSteps, insertWorkflows } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const created = Date.now() - 600_000

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }
type Step = {
  number: number
  name: string
  startedAt: number | null
  completedAt: number | null
  failed: boolean
  childWorkflowId: string | null
}
type Page = {
  steps: Step[]
  next: number | null
  total: number | null
  firstStepNumber: number | null
  pollSeconds: number
}

let store: TestDatabase
let server: Server
let data: DbosDatabase
let admin: Signed
let viewer: Signed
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

function stepsAddress(id: string, after?: number | string, totals = false): string {
  const params = new URLSearchParams({ id })
  if (after !== undefined) {
    params.set('after', String(after))
  }
  if (totals) {
    params.set('total', '1')
  }
  return `/api/workflow-steps?${params}`
}

async function pageOf(id: string, after?: number | string, totals = false): Promise<Page> {
  const reply = await call(admin, 'GET', stepsAddress(id, after, totals))
  expect(reply.status).toBe(200)
  return reply.json as unknown as Page
}

async function seedWorkflow(id: string, status = 'SUCCESS') {
  await insertWorkflows(await client(), [
    { id, createdAt: created, status, startedAt: created + 10, completedAt: created + 5_000 },
  ])
}

let seeding: pg.Client | null = null
async function client(): Promise<pg.Client> {
  if (seeding === null) {
    seeding = new pg.Client({ connectionString: data.adminDatabaseUrl })
    await seeding.connect()
  }
  return seeding
}

async function seedSteps(id: string, firstNumber: number, count: number) {
  await insertSteps(
    await client(),
    Array.from({ length: count }, (_, i) => ({
      workflowId: id,
      functionId: firstNumber + i,
      name: `step_${firstNumber + i}`,
      startedAt: created + 100 + i * 10,
      completedAt: created + 105 + i * 10,
    })),
  )
}

beforeAll(async () => {
  store = await createDatabase()
  data = await createDbosDatabase(132, { workflowTables: true })
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
    PHAROS_POLL_DETAIL_SECONDS: '3',
  })
  const storeClient = new pg.Client({ connectionString: store.url })
  await storeClient.connect()
  try {
    await storeClient.query(
      'INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)',
      ['vera', await hashPassword(viewerPassword), 'viewer'],
    )
  } finally {
    await storeClient.end()
  }
  admin = await signIn('admin', adminPassword)
  viewer = await signIn('vera', viewerPassword)

  for (const id of [
    'wf-from-zero',
    'wf-from-one',
    'wf-empty',
    'wf-long',
    'wf-kinds',
    'wf-odd/id',
  ]) {
    await seedWorkflow(id)
  }
  await seedSteps('wf-negative', -1, 3)
  await seedSteps('wf-from-zero', 0, 3)
  await seedSteps('wf-from-one', 1, 3)
  await seedSteps('wf-long', 0, 450)
  const seed = await client()
  await seed.query(
    `INSERT INTO dbos.operation_outputs
       (workflow_uuid, function_id, function_name, started_at_epoch_ms, completed_at_epoch_ms, error, child_workflow_id)
     VALUES ('wf-kinds', 0, 'done', $1, $2, NULL, NULL),
            ('wf-kinds', 1, 'boom', $1, $2, 'secret stack trace text', NULL),
            ('wf-kinds', 2, 'still_going', $1, NULL, NULL, NULL),
            ('wf-kinds', 3, 'start_child', $1, $2, NULL, 'child-workflow-7')`,
    [created + 100, created + 150],
  )
  await seedSteps('wf-odd/id', 1, 1)

  const read = await data.makeRole('read')
  const write = await data.makeRole('write')
  secrets.push(read.password, write.password)
  const saved = await call(admin, 'POST', '/api/connections', {
    name: 'steps',
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(saved.status).toBe(201)
  const id = String(saved.json.id)
  expect((await call(admin, 'PUT', '/api/active-connection', { id })).status).toBe(200)
  expect((await call(viewer, 'PUT', '/api/active-connection', { id })).status).toBe(200)
}, 120_000)

afterAll(async () => {
  await seeding?.end()
  await server?.stop()
  await store?.drop()
  await data?.drop()
})

describe('the workflow steps endpoint', () => {
  it('is refused without a session', async () => {
    expect((await call(null, 'GET', stepsAddress('wf-from-zero'))).status).toBe(401)
  })

  it('returns the steps as stored, with their stored numbers and times', async () => {
    const page = await pageOf('wf-from-zero')
    expect(page.pollSeconds).toBe(3)
    expect(page.steps).toEqual([
      {
        number: 0,
        name: 'step_0',
        startedAt: created + 100,
        completedAt: created + 105,
        failed: false,
        childWorkflowId: null,
      },
      {
        number: 1,
        name: 'step_1',
        startedAt: created + 110,
        completedAt: created + 115,
        failed: false,
        childWorkflowId: null,
      },
      {
        number: 2,
        name: 'step_2',
        startedAt: created + 120,
        completedAt: created + 125,
        failed: false,
        childWorkflowId: null,
      },
    ])
    expect(page.next).toBeNull()
  })

  it('reports the lowest stored step number, whether the workflow starts at 0 or 1', async () => {
    expect((await pageOf('wf-from-zero')).firstStepNumber).toBe(0)
    expect((await pageOf('wf-from-one')).firstStepNumber).toBe(1)
    expect((await pageOf('wf-from-one')).steps.map((s) => s.number)).toEqual([1, 2, 3])
  })

  it('reports no lowest step and a total of 0 for a workflow without steps', async () => {
    const page = await pageOf('wf-empty')
    expect(page).toMatchObject({ steps: [], next: null, total: 0, firstStepNumber: null })
  })

  it('pages 200 steps at a time with the exact total on the first page', async () => {
    const first = await pageOf('wf-long')
    expect(first.steps).toHaveLength(200)
    expect(first.steps[0]?.number).toBe(0)
    expect(first.steps.at(-1)?.number).toBe(199)
    expect(first.total).toBe(450)
    expect(first.next).toBe(199)

    const second = await pageOf('wf-long', first.next ?? -1)
    expect(second.steps).toHaveLength(200)
    expect(second.steps[0]?.number).toBe(200)
    expect(second.total).toBeNull()
    expect(second.firstStepNumber).toBeNull()
    expect(second.next).toBe(399)

    const third = await pageOf('wf-long', second.next ?? -1)
    expect(third.steps.map((s) => s.number)).toEqual(Array.from({ length: 50 }, (_, i) => 400 + i))
    expect(third.next).toBeNull()
  })

  it('counts again on a later page only when asked, as a poll of the last page does', async () => {
    const page = await pageOf('wf-long', 399, true)
    expect(page.total).toBe(450)
    expect(page.firstStepNumber).toBe(0)
    expect(page.steps).toHaveLength(50)
  })

  it('returns a step stored below zero on the first page, as the counts include it', async () => {
    const first = await pageOf('wf-negative')
    expect(first.steps.map((s) => s.number)).toEqual([-1, 0, 1])
    expect(first.firstStepNumber).toBe(-1)
    expect(first.total).toBe(3)
  })

  it('pages from step 0 when the cursor is 0, so the step after 0 comes next', async () => {
    const page = await pageOf('wf-from-zero', 0)
    expect(page.steps.map((s) => s.number)).toEqual([1, 2])
  })

  it('marks a step with a stored error as failed and never returns the error text', async () => {
    const reply = await call(admin, 'GET', stepsAddress('wf-kinds'))
    const page = reply.json as unknown as Page
    expect(page.steps.map((s) => [s.number, s.failed])).toEqual([
      [0, false],
      [1, true],
      [2, false],
      [3, false],
    ])
    expect(reply.text).not.toContain('secret stack trace text')
  })

  it('returns a step without a completion time with its completion as null', async () => {
    const running = (await pageOf('wf-kinds')).steps.find((s) => s.number === 2)
    expect(running).toMatchObject({ startedAt: created + 100, completedAt: null })
  })

  it('returns the child workflow id of a step that started one', async () => {
    const steps = (await pageOf('wf-kinds')).steps
    expect(steps.find((s) => s.number === 3)?.childWorkflowId).toBe('child-workflow-7')
    expect(steps.find((s) => s.number === 0)?.childWorkflowId).toBeNull()
  })

  it('finds the steps of an id that a path segment could not carry', async () => {
    expect((await pageOf('wf-odd/id')).steps.map((s) => s.number)).toEqual([1])
  })

  it('answers an empty page for a workflow that does not exist', async () => {
    expect(await pageOf('no-such-workflow')).toMatchObject({ steps: [], total: 0 })
  })

  it.each([
    ['no id', ''],
    ['an empty id', '?id='],
    ['a control character', `?id=${encodeURIComponent('a\u0001b')}`],
    ['an id over 1,024 characters', `?id=${'x'.repeat(1_025)}`],
  ])('refuses %s with a message', async (_label, query) => {
    const reply = await call(admin, 'GET', `/api/workflow-steps${query}`)
    expect(reply.status).toBe(400)
    expect(reply.json.error).toBe('bad_request')
    expect(String(reply.json.message)).toMatch(/^id must/)
  })

  it.each(['-1', 'abc', '1.5', '01', '2147483648', ' 3', ''])(
    'refuses the step cursor %j',
    async (after) => {
      const reply = await call(admin, 'GET', stepsAddress('wf-long', after))
      expect(reply.status).toBe(400)
      expect(reply.json.error).toBe('bad_request')
      expect(String(reply.json.message)).toMatch(/^after must/)
    },
  )

  it('lets a viewer read it, and never returns a connection string or a password', async () => {
    const reply = await call(viewer, 'GET', stepsAddress('wf-from-zero'))
    expect(reply.status).toBe(200)
    for (const secret of secrets) {
      expect(reply.text).not.toContain(secret)
    }
    expect(reply.text).not.toContain('postgres://')
  })

  it('refuses a write to the steps address and leaves the steps alone', async () => {
    const reply = await call(viewer, 'DELETE', stepsAddress('wf-from-zero'))
    expect([403, 404, 405]).toContain(reply.status)
    const still = await data.admin((c) =>
      c.query("SELECT 1 FROM dbos.operation_outputs WHERE workflow_uuid = 'wf-from-zero'"),
    )
    expect(still.rowCount).toBe(3)
  })

  it('refuses a step that completes before it starts instead of drawing it', async () => {
    await seedWorkflow('wf-corrupt')
    await insertSteps(await client(), [
      {
        workflowId: 'wf-corrupt',
        functionId: 0,
        startedAt: created + 500,
        completedAt: created + 100,
      },
    ])
    const reply = await call(admin, 'GET', stepsAddress('wf-corrupt'))
    expect(reply.status).toBe(502)
    expect(reply.json.error).toBe('invalid_stored_data')
    expect(String(reply.json.message)).toMatch(/^Stored step times are invalid/)
  })
})

import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDbosDatabase, type DbosDatabase } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const created = Date.now() - 600_000
const tsStored = JSON.stringify({
  json: { name: 'Error', message: 'card declined' },
  __dbos_serializer: 'superjson',
})
const oddIds = ['..', '.', 'back\\slash', 'literal%41', 'a/b', 'id with space/and é']

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }
type Detail = {
  id: string
  status: string
  name: string
  queue: string | null
  executorId: string | null
  applicationVersion: string | null
  applicationName: string | null
  createdAt: number
  startedAt: number | null
  completedAt: number | null
  recoveryAttempts: number
  serialization: string | null
  error: string | null
  errorBytes: number | null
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

function detailOf(reply: Reply): Detail {
  expect(reply.status).toBe(200)
  return reply.json.workflow as Detail
}

type Seed = {
  id: string
  status: string
  serialization: string | null
  error?: string | null
  statusError?: string | null
  attempts?: number
}

async function seed(rows: readonly Seed[]) {
  await data.admin(async (c) => {
    for (const row of rows) {
      await c.query(
        `INSERT INTO dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name,
            executor_id, created_at, updated_at, started_at_epoch_ms, completed_at,
            serialization, error, recovery_attempts)
         VALUES ($1, $2, 'checkout', 'payments', 'v7', 'shop', 'exec-9', $3, $3, $4, $5, $6, $7, $8)`,
        [
          row.id,
          row.status,
          created,
          created + 10,
          created + 2_010,
          row.serialization,
          row.statusError ?? null,
          row.attempts ?? 1,
        ],
      )
      if (row.error !== undefined && row.error !== null) {
        await c.query('INSERT INTO dbos.workflow_output (workflow_uuid, error) VALUES ($1, $2)', [
          row.id,
          row.error,
        ])
      }
    }
  })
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
  await seed([
    {
      id: 'wf-ts-failed',
      status: 'ERROR',
      serialization: 'js_superjson',
      error: tsStored,
      attempts: 4,
    },
    { id: 'wf-py', status: 'SUCCESS', serialization: 'py_pickle' },
    { id: 'wf-portable', status: 'SUCCESS', serialization: 'portable_json' },
    { id: 'wf-untagged', status: 'SUCCESS', serialization: null },
    {
      id: 'wf-py-failed',
      status: 'ERROR',
      serialization: 'py_pickle',
      error: 'gASVBQAAAAAAAACMAXiULg==',
    },
    {
      id: 'wf-huge-error',
      status: 'ERROR',
      serialization: 'js_superjson',
      error: 'x'.repeat(300_000),
    },
    {
      id: 'wf-legacy',
      status: 'ERROR',
      serialization: 'js_superjson',
      statusError: 'legacy status text',
    },
    {
      id: 'wf-both',
      status: 'ERROR',
      serialization: 'js_superjson',
      statusError: 'stale status text',
      error: 'newer output text',
    },
    ...oddIds.map((id) => ({ id, status: 'SUCCESS', serialization: 'py_pickle' })),
  ])
  const read = await data.makeRole('read')
  const write = await data.makeRole('write')
  secrets.push(read.password, write.password)
  const saved = await call(admin, 'POST', '/api/connections', {
    name: 'detail',
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(saved.status).toBe(201)
  const id = String(saved.json.id)
  expect((await call(admin, 'PUT', '/api/active-connection', { id })).status).toBe(200)
  expect((await call(viewer, 'PUT', '/api/active-connection', { id })).status).toBe(200)
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await store?.drop()
  await data?.drop()
})

describe('the workflow detail endpoint', () => {
  it('is refused without a session', async () => {
    expect((await call(null, 'GET', '/api/workflow-detail?id=wf-py')).status).toBe(401)
  })

  it('returns every fact the pane shows, as stored, with the detail poll interval', async () => {
    const reply = await call(admin, 'GET', '/api/workflow-detail?id=wf-ts-failed')
    const workflow = detailOf(reply)
    expect(reply.json.pollSeconds).toBe(3)
    expect(workflow).toEqual({
      id: 'wf-ts-failed',
      status: 'ERROR',
      name: 'checkout',
      queue: 'payments',
      executorId: 'exec-9',
      applicationVersion: 'v7',
      applicationName: 'shop',
      createdAt: created,
      startedAt: created + 10,
      completedAt: created + 2_010,
      recoveryAttempts: 4,
      serialization: 'js_superjson',
      error: tsStored,
      errorBytes: tsStored.length,
    })
  })

  it('passes the recorded serialization through and never guesses a language', async () => {
    for (const [id, serialization] of [
      ['wf-py', 'py_pickle'],
      ['wf-portable', 'portable_json'],
      ['wf-untagged', null],
    ] as const) {
      const workflow = detailOf(await call(admin, 'GET', `/api/workflow-detail?id=${id}`))
      expect(workflow.serialization, id).toBe(serialization)
      expect(workflow.error, id).toBeNull()
      expect(workflow.errorBytes, id).toBeNull()
    }
  })

  it('returns a pickled error as stored text and its size, for the page to label', async () => {
    const workflow = detailOf(await call(admin, 'GET', '/api/workflow-detail?id=wf-py-failed'))
    expect(workflow.serialization).toBe('py_pickle')
    expect(workflow.error).toBe('gASVBQAAAAAAAACMAXiULg==')
    expect(workflow.errorBytes).toBe(24)
  })

  it('does not load an error over 256 KiB, and reports its size', async () => {
    const reply = await call(admin, 'GET', '/api/workflow-detail?id=wf-huge-error')
    const workflow = detailOf(reply)
    expect(workflow.error).toBeNull()
    expect(workflow.errorBytes).toBe(300_000)
    expect(reply.text.length).toBeLessThan(5_000)
  })

  it.each(oddIds)('finds the id %j that a path segment could not carry', async (id) => {
    const reply = await call(admin, 'GET', `/api/workflow-detail?${new URLSearchParams({ id })}`)
    expect(detailOf(reply).id).toBe(id)
  })

  it('reads the error from the output table, where the SDK writes it', async () => {
    const workflow = detailOf(await call(admin, 'GET', '/api/workflow-detail?id=wf-ts-failed'))
    const stored = await data.admin((c) =>
      c.query<{ error: string | null }>(
        "SELECT (SELECT error FROM dbos.workflow_status WHERE workflow_uuid = 'wf-ts-failed') AS error",
      ),
    )
    expect(stored.rows[0]?.error).toBeNull()
    expect(workflow.error).toBe(tsStored)
  })

  it('reads an error of an older row from the status table', async () => {
    const workflow = detailOf(await call(admin, 'GET', '/api/workflow-detail?id=wf-legacy'))
    expect(workflow.error).toBe('legacy status text')
    expect(workflow.errorBytes).toBe(18)
  })

  it('prefers the output table when both hold an error, as the SDK does', async () => {
    const workflow = detailOf(await call(admin, 'GET', '/api/workflow-detail?id=wf-both'))
    expect(workflow.error).toBe('newer output text')
    expect(workflow.errorBytes).toBe(17)
  })

  it.each([
    ['no id', ''],
    ['an empty id', '?id='],
    ['a control character', `?id=${encodeURIComponent('a\u0001b')}`],
    ['a null byte', '?id=a%00b'],
    ['an id over 1,024 characters', `?id=${'x'.repeat(1_025)}`],
  ])('refuses %s with a message', async (_label, query) => {
    const reply = await call(admin, 'GET', `/api/workflow-detail${query}`)
    expect(reply.status).toBe(400)
    expect(reply.json.error).toBe('bad_request')
    expect(String(reply.json.message)).toMatch(/^id must/)
  })

  it('answers 404 not_found for a workflow that does not exist, and does not look like a failure of the database', async () => {
    const reply = await call(admin, 'GET', '/api/workflow-detail?id=deleted-meanwhile')
    expect(reply.status).toBe(404)
    expect(reply.json.error).toBe('not_found')
    expect(String(reply.json.message)).toContain('no longer exists')
  })

  it('answers 404 for a workflow deleted after it was first read', async () => {
    await seed([{ id: 'wf-doomed', status: 'SUCCESS', serialization: null }])
    expect((await call(admin, 'GET', '/api/workflow-detail?id=wf-doomed')).status).toBe(200)
    await data.admin((c) =>
      c.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = 'wf-doomed'"),
    )
    expect((await call(admin, 'GET', '/api/workflow-detail?id=wf-doomed')).status).toBe(404)
  })

  it('lets a viewer read it, and never returns a connection string or a password', async () => {
    const reply = await call(viewer, 'GET', '/api/workflow-detail?id=wf-py')
    expect(detailOf(reply).id).toBe('wf-py')
    for (const secret of secrets) {
      expect(reply.text).not.toContain(secret)
    }
    expect(reply.text).not.toContain('postgres://')
  })

  it('refuses a write to the detail address', async () => {
    const reply = await call(viewer, 'DELETE', '/api/workflow-detail?id=wf-py')
    expect([403, 404, 405]).toContain(reply.status)
    const still = await data.admin((c) =>
      c.query("SELECT 1 FROM dbos.workflow_status WHERE workflow_uuid = 'wf-py'"),
    )
    expect(still.rowCount).toBe(1)
  })
})

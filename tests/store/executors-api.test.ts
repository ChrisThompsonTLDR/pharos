import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { executorHintFor } from '../../src/executors/hint'
import { hashPassword } from '../../src/server/auth/password'
import {
  type ExecutorsView,
  executorScanCap,
  executorWindowMs,
  readExecutors,
} from '../../src/server/dbos/read'
import { createDbosDatabase, type DbosDatabase, insertWorkflows } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const now = Date.now()
const minute = 60_000

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }
type Listed = {
  executorId: string
  applicationName: string | null
  applicationVersion: string | null
  lastActivityMs: number
  activeWorkflows: number
}

let store: TestDatabase
let server: Server
let busy: DbosDatabase
let idle: DbosDatabase
let admin: Signed
let viewer: Signed
let busyConnection = ''
let idleConnection = ''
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

function listed(reply: Reply): Listed[] {
  return reply.json.executors as Listed[]
}

beforeAll(async () => {
  store = await createDatabase()
  busy = await createDbosDatabase(132, { workflowTables: true })
  idle = await createDbosDatabase(132, { workflowTables: true })
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
    PHAROS_POLL_OVERVIEW_SECONDS: '11',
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
  await busy.admin(async (c) => {
    await insertWorkflows(c, [
      { id: 'a-1', createdAt: now - 10 * minute, executor: 'exec-a', version: 'v2' },
      {
        id: 'a-2',
        createdAt: now - 3 * minute,
        executor: 'exec-a',
        version: 'v2',
        status: 'PENDING',
      },
      {
        id: 'a-3',
        createdAt: now - 2 * minute,
        executor: 'exec-a',
        version: 'v2',
        status: 'PENDING',
      },
      { id: 'b-1', createdAt: now - 30 * minute, executor: 'exec-b', version: 'v1' },
      {
        id: 'b-2',
        createdAt: now - 25 * minute,
        executor: 'exec-b',
        version: 'v1',
        status: 'ENQUEUED',
        queue: 'orders',
      },
      { id: 'old-1', createdAt: now - 2 * 3_600_000, executor: 'exec-old', version: 'v0' },
      {
        id: 'picked-up',
        createdAt: now - 3 * 3_600_000,
        startedAt: now - 5 * minute,
        executor: 'exec-c',
        version: 'v3',
        status: 'PENDING',
      },
      {
        id: 'resumed',
        createdAt: now - 3 * 3_600_000,
        startedAt: now - 3 * 3_600_000,
        completedAt: now - 3 * 3_600_000,
        executor: 'exec-dead',
        version: 'v0',
      },
      {
        id: 'canceled',
        createdAt: now - 10 * minute,
        executor: 'exec-canceled',
        version: 'v0',
        status: 'CANCELLED',
      },
      {
        id: 'unserved',
        createdAt: now - minute,
        executor: 'client',
        version: 'unsupported-executor-version',
        status: 'ENQUEUED',
        queue: 'unserved',
      },
    ])
    await c.query(
      `UPDATE dbos.workflow_status
          SET status = 'ENQUEUED', started_at_epoch_ms = NULL, completed_at = NULL, updated_at = $1
        WHERE workflow_uuid = 'resumed'`,
      [now],
    )
    await c.query('UPDATE dbos.workflow_status SET updated_at = $1 WHERE workflow_uuid = $2', [
      now - 5 * minute,
      'picked-up',
    ])
    await c.query('UPDATE dbos.workflow_status SET updated_at = $1 WHERE workflow_uuid = $2', [
      now - minute,
      'a-3',
    ])
    await c.query('UPDATE dbos.workflow_status SET updated_at = $1 WHERE workflow_uuid = $2', [
      now - 20 * minute,
      'b-1',
    ])
    await c.query('UPDATE dbos.workflow_status SET updated_at = $1 WHERE workflow_uuid = $2', [
      now - 10 * 3_600_000,
      'old-1',
    ])
    await c.query(
      `INSERT INTO dbos.workflow_status (workflow_uuid, status, name, executor_id, created_at, updated_at)
       VALUES ('no-executor', 'ENQUEUED', 'checkout', NULL, $1, $1)`,
      [now - minute],
    )
  })
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await store?.drop()
  await busy?.drop()
  await idle?.drop()
})

describe('the executors endpoint', () => {
  it('is refused without a session', async () => {
    expect((await call(null, 'GET', '/api/executors')).status).toBe(401)
  })

  it('says so when no connection is active', async () => {
    const reply = await call(admin, 'GET', '/api/executors')
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('no_active_connection')
  })

  it('lists the distinct executor ids seen in the last hour with application, version, last activity and pending workflows', async () => {
    busyConnection = await connect('busy', busy)
    await activate(busyConnection)
    const reply = await call(admin, 'GET', '/api/executors')
    expect(reply.status).toBe(200)
    expect(reply.json.pollSeconds).toBe(11)
    expect(reply.json.windowMs).toBe(3_600_000)
    expect(reply.json.truncated).toBe(false)
    expect(listed(reply)).toEqual([
      {
        executorId: 'exec-a',
        applicationName: 'shop',
        applicationVersion: 'v2',
        lastActivityMs: now - minute,
        activeWorkflows: 2,
      },
      {
        executorId: 'exec-c',
        applicationName: 'shop',
        applicationVersion: 'v3',
        lastActivityMs: now - 5 * minute,
        activeWorkflows: 1,
      },
      {
        executorId: 'exec-b',
        applicationName: 'shop',
        applicationVersion: 'v1',
        lastActivityMs: now - 20 * minute,
        activeWorkflows: 0,
      },
    ])
  })

  it('leaves out an executor seen only before the last hour and a workflow with no executor id', async () => {
    const ids = listed(await call(admin, 'GET', '/api/executors')).map((e) => e.executorId)
    expect(ids).not.toContain('exec-old')
    expect(ids).toHaveLength(3)
  })

  it('finds an executor that picked up a workflow created more than an hour ago', async () => {
    const found = listed(await call(admin, 'GET', '/api/executors')).find(
      (e) => e.executorId === 'exec-c',
    )
    expect(found?.activeWorkflows).toBe(1)
  })

  it('does not count a resumed, canceled or queued-again workflow as activity of the executor id it still carries', async () => {
    const ids = listed(await call(admin, 'GET', '/api/executors')).map((e) => e.executorId)
    expect(ids).not.toContain('exec-dead')
    expect(ids).not.toContain('exec-canceled')
    expect(ids).not.toContain('client')
  })

  it('tells the hint that no executor runs the unsupported-executor-version', async () => {
    const view = (await call(admin, 'GET', '/api/executors')).json as unknown as ExecutorsView
    expect(
      executorHintFor(view, {
        applicationName: 'shop',
        applicationVersion: 'unsupported-executor-version',
      }).kind,
    ).toBe('none_seen')
    expect(executorHintFor(view, { applicationName: 'shop', applicationVersion: 'v2' }).kind).toBe(
      'seen',
    )
    expect(executorHintFor(view, { applicationName: 'other', applicationVersion: 'v2' }).kind).toBe(
      'none_seen',
    )
  })

  it('lets a viewer read it', async () => {
    expect(
      (await call(viewer, 'PUT', '/api/active-connection', { id: busyConnection })).status,
    ).toBe(200)
    const reply = await call(viewer, 'GET', '/api/executors')
    expect(reply.status).toBe(200)
    expect(listed(reply)).toHaveLength(3)
  })

  it('answers an empty list, not an error, for a database with no recent executor ids', async () => {
    idleConnection = await connect('idle', idle)
    await activate(idleConnection)
    const reply = await call(admin, 'GET', '/api/executors')
    expect(reply.status).toBe(200)
    expect(reply.json.executors).toEqual([])
    expect(reply.json.truncated).toBe(false)
  })

  it('never returns a connection string or a password', async () => {
    await activate(busyConnection)
    const reply = await call(admin, 'GET', '/api/executors')
    for (const secret of secrets) {
      expect(reply.text).not.toContain(secret)
    }
    expect(reply.text).not.toContain('postgres://')
  })
})

describe('the executors read', () => {
  it('stops scanning at its row cap and says the list may be incomplete', async () => {
    const read = await busy.makeRole('read')
    secrets.push(read.password)
    const settings = { statementTimeoutMs: 5_000, poolSize: 2 }
    const capped = await readExecutors(read.url, { nowMs: now, cap: 3 }, settings)
    expect(capped.truncated).toBe(true)
    expect(capped.scanCap).toBe(3)
    expect(capped.executors.map((e) => e.executorId)).toEqual(['exec-a', 'exec-c'])
    const whole = await readExecutors(read.url, { nowMs: now, cap: 100 }, settings)
    expect(whole.truncated).toBe(false)
    expect(whole.executors).toHaveLength(3)
  })

  it('has a window of one hour and a row cap of 10,000', () => {
    expect(executorWindowMs).toBe(3_600_000)
    expect(executorScanCap).toBe(10_000)
  })
})

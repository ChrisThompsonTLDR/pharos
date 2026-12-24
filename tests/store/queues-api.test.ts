import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import type { QueueSummary } from '../../src/server/dbos/queueSummary'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import {
  createDbosDatabase,
  type DbosDatabase,
  insertQueues,
  insertWorkflows,
  type NewWorkflow,
} from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const refreshSeconds = 9

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }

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

function queuesOf(reply: Reply): QueueSummary[] {
  return reply.json.queues as QueueSummary[]
}

async function database(version: number): Promise<DbosDatabase> {
  const created = await createDbosDatabase(version, { workflowTables: true, queueTable: true })
  databases.push(created)
  return created
}

const tag = () => randomUUID().slice(0, 8)

function workflows(queue: string | null, status: string, count: number): NewWorkflow[] {
  return Array.from({ length: count }, () => ({
    id: randomUUID(),
    createdAt: Date.now(),
    status,
    queue,
  }))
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

describe('the queues endpoint', () => {
  it('is refused without a session', async () => {
    expect((await call(null, 'GET', '/api/queues')).status).toBe(401)
  })

  it('says so when no connection is active', async () => {
    const reply = await call(admin, 'GET', '/api/queues')
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('no_active_connection')
  })

  it.each([125, 132])(
    'at schema %i (synthetic: the real columns, no real 125 here, which the e2e v125 project covers) lists each stored queue with its configuration and its live depth',
    async (version) => {
      const id = tag()
      const orders = `orders-${id}`
      const plain = `plain-${id}`
      const parted = `parted-${id}`
      const unserved = `unserved-${id}`
      const db = await database(version)
      await db.admin(async (client) => {
        await insertQueues(client, [
          {
            name: orders,
            concurrency: 4,
            workerConcurrency: 2,
            rateLimit: { limit: 5, periodSec: 60 },
            pollingIntervalSec: 0.25,
            application: 'shop-python',
          },
          { name: plain },
          {
            name: parted,
            partitionConcurrency: 3,
            partitionWorkerConcurrency: 2,
            partitionRateLimit: { limit: 10, periodSec: 1.5 },
            application: 'shop-ts',
          },
        ])
        await insertWorkflows(client, [
          ...workflows(orders, 'ENQUEUED', 3),
          ...workflows(orders, 'PENDING', 2),
          ...workflows(orders, 'SUCCESS', 4),
          ...workflows(orders, 'CANCELLED', 1),
          ...workflows(unserved, 'ENQUEUED', 2),
          ...workflows(null, 'PENDING', 5),
        ])
      })
      await activate(admin, await connect(`queues-${version}-${id}`, db))
      const reply = await call(admin, 'GET', '/api/queues')
      expect(reply.status, reply.text).toBe(200)
      expect(reply.json.refreshSeconds).toBe(refreshSeconds)
      expect(reply.json.schemaVersion).toBe(version)
      expect(reply.json.capped).toBe(false)
      expect(reply.json.depthCapped).toBe(false)
      const byName = Object.fromEntries(queuesOf(reply).map((queue) => [queue.name, queue]))
      expect(Object.keys(byName).sort()).toEqual([orders, parted, plain, unserved].sort())
      expect(byName[orders]).toEqual({
        name: orders,
        registered: true,
        unverified: false,
        application: 'shop-python',
        concurrency: 4,
        workerConcurrency: 2,
        pollingIntervalSec: 0.25,
        rateLimit: { limit: 5, periodSec: 60 },
        partitioned: false,
        partitionConcurrency: null,
        partitionWorkerConcurrency: null,
        partitionRateLimit: null,
        enqueued: 3,
        pending: 2,
      })
      expect(byName[plain]).toMatchObject({
        registered: true,
        application: null,
        concurrency: null,
        rateLimit: null,
        pollingIntervalSec: 1,
        partitioned: false,
        enqueued: 0,
        pending: 0,
      })
      expect(byName[parted]).toMatchObject({
        application: 'shop-ts',
        partitioned: true,
        partitionConcurrency: 3,
        partitionWorkerConcurrency: 2,
        partitionRateLimit: { limit: 10, periodSec: 1.5 },
      })
      expect(byName[unserved]).toMatchObject({
        registered: false,
        application: null,
        concurrency: null,
        enqueued: 2,
        pending: 0,
      })
    },
  )

  it('counts only enqueued and pending workflows that are on a queue', async () => {
    const id = tag()
    const name = `depth-${id}`
    const db = await database(132)
    await db.admin(async (client) => {
      await insertQueues(client, [{ name }])
      await insertWorkflows(client, [
        ...workflows(name, 'ENQUEUED', 1),
        ...workflows(name, 'DELAYED', 2),
        ...workflows(name, 'SUSPENDED', 2),
        ...workflows(name, 'ERROR', 3),
        ...workflows(null, 'ENQUEUED', 4),
      ])
    })
    await activate(admin, await connect(`queues-depth-${id}`, db))
    const found = queuesOf(await call(admin, 'GET', '/api/queues'))
    expect(found.map((queue) => queue.name)).toEqual([name])
    expect(found[0]).toMatchObject({ enqueued: 1, pending: 0 })
  })

  it('lists nothing, with no error, for a database without queues', async () => {
    const db = await database(132)
    await activate(admin, await connect(`queues-empty-${tag()}`, db))
    const reply = await call(admin, 'GET', '/api/queues')
    expect(reply.status).toBe(200)
    expect(queuesOf(reply)).toEqual([])
  })

  it('lets a viewer read it', async () => {
    const id = tag()
    const name = `viewer-${id}`
    const db = await database(132)
    await db.admin((client) => insertQueues(client, [{ name }]))
    await activate(viewer, await connect(`queues-viewer-${id}`, db))
    const reply = await call(viewer, 'GET', '/api/queues')
    expect(reply.status).toBe(200)
    expect(queuesOf(reply).map((queue) => queue.name)).toEqual([name])
  })

  it('refuses a queue row stored with only half of its rate limit, saying so instead of guessing', async () => {
    const id = tag()
    const db = await database(132)
    await db.admin(async (client) => {
      await insertQueues(client, [{ name: `half-${id}` }])
      await client.query('UPDATE dbos.queues SET rate_limit_max = 5')
    })
    await activate(admin, await connect(`queues-half-${id}`, db))
    const reply = await call(admin, 'GET', '/api/queues')
    expect(reply.status).toBe(502)
    expect(reply.json.error).toBe('database_unreachable')
    expect(String(reply.json.message)).toContain('only half of its pair')
  })

  it('answers a read that runs past the timeout with a message that names no time range', async () => {
    const db = await database(132)
    await activate(admin, await connect(`queues-slow-${tag()}`, db))
    const locker = new pg.Client({ connectionString: db.adminDatabaseUrl })
    await locker.connect()
    await locker.query('BEGIN')
    await locker.query('LOCK TABLE dbos.queues IN ACCESS EXCLUSIVE MODE')
    try {
      const reply = await call(admin, 'GET', '/api/queues')
      expect(reply.status).toBe(504)
      expect(reply.json.error).toBe('query_timeout')
      expect(String(reply.json.message)).toMatch(/1 second limit/)
      expect(String(reply.json.message)).not.toMatch(/time range/)
      expect(reply.json.queues).toBeUndefined()
    } finally {
      await locker.query('ROLLBACK')
      await locker.end()
    }
  })

  it('never returns a connection string or a password', async () => {
    const reply = await call(admin, 'GET', '/api/queues')
    for (const secret of secrets) {
      expect(reply.text).not.toContain(secret)
    }
    expect(reply.text).not.toContain('postgres://')
  })

  it('refuses a database whose schema version is outside the window', async () => {
    const db = await database(132)
    await activate(admin, await connect(`queues-doomed-${tag()}`, db))
    await db.setSchemaVersion(supportedSchemaVersions.max + 1)
    const reply = await call(admin, 'GET', '/api/queues')
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('unsupported_schema_version')
    expect(reply.json.queues).toBeUndefined()
  })
})

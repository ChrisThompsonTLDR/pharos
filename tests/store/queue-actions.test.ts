import { randomUUID } from 'node:crypto'
import { DBOS, DBOSClient } from '@dbos-inc/dbos-sdk'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerOnClient } from '../../src/server/actions/client'
import { hashPassword } from '../../src/server/auth/password'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import { createDbosDatabase, DbosDatabase, insertQueues } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const password = 'queue-actions-password-1'
const adminPassword = 'first-admin-password-1'

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Audit = {
  actor: string
  actor_role: string
  action: string
  connection_name: string | null
  target_ids: string[]
  parameters: Record<string, unknown>
  outcome: string
  message: string | null
}
type StoredQueue = {
  name: string
  concurrency: number | null
  worker_concurrency: number | null
  rate_limit_max: number | null
  rate_limit_period_sec: number | null
  partition_concurrency: number | null
  partition_worker_concurrency: number | null
  partition_rate_limit_max: number | null
  partition_rate_limit_period_sec: number | null
  polling_interval_sec: number
  application_name: string | null
  priority_enabled: boolean
}

let store: TestDatabase
let server: Server
let live: DbosDatabase
let rejecting: DbosDatabase
let old: DbosDatabase
let client: DBOSClient
let admin: Signed
let adminOnRejecting: Signed
let adminOnOld: Signed
let operator: Signed
let viewer: Signed

async function signIn(username: string, secret: string): Promise<Signed> {
  const csrf = await fetch(`${server.baseUrl}/api/auth/csrf`)
  const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const response = await fetch(`${server.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, cookie: loginCookie },
    body: JSON.stringify({ username, password: secret }),
  })
  expect(response.status).toBe(200)
  const cookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const body = (await response.json()) as { csrfToken: string }
  return { cookie, csrfToken: body.csrfToken }
}

async function call(who: Signed, method: string, path: string, body?: unknown) {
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
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text)
  } catch {
    json = {}
  }
  return { status: response.status, text, json }
}

async function inStore<T>(work: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: store.url })
  await c.connect()
  try {
    return await work(c)
  } finally {
    await c.end()
  }
}

const auditFor = (queue: string) =>
  inStore(
    async (c) =>
      (
        await c.query<Audit>(
          `SELECT actor, actor_role, action, connection_name, target_ids, parameters, outcome, message
             FROM audit_log WHERE $1 = ANY(target_ids) ORDER BY id`,
          [queue],
        )
      ).rows,
  )

async function storedQueue(into: DbosDatabase, name: string): Promise<StoredQueue | undefined> {
  return into.admin(
    async (c) =>
      (
        await c.query<StoredQueue>(
          `SELECT name, concurrency, worker_concurrency, rate_limit_max, rate_limit_period_sec,
                  partition_concurrency, partition_worker_concurrency, partition_rate_limit_max,
                  partition_rate_limit_period_sec, polling_interval_sec, application_name,
                  priority_enabled
             FROM dbos.queues WHERE name = $1`,
          [name],
        )
      ).rows[0],
  )
}

const uniqueQueue = () => `q-${randomUUID().slice(0, 8)}`

async function waitOn(queue: string, count: number, pending = 0): Promise<string[]> {
  const ids: string[] = []
  for (let index = 0; index < count; index++) {
    const handle = await client.enqueuePortable(
      { workflowName: 'nobody_runs_this', queueName: queue, workflowID: randomUUID() },
      [],
    )
    ids.push(handle.workflowID)
  }
  for (const id of ids.slice(0, pending)) {
    await live.admin((c) =>
      c.query("UPDATE dbos.workflow_status SET status = 'PENDING' WHERE workflow_uuid = $1", [id]),
    )
  }
  return ids
}

async function statusOf(id: string): Promise<string | undefined> {
  return live.admin(
    async (c) =>
      (
        await c.query<{ status: string }>(
          'SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1',
          [id],
        )
      ).rows[0]?.status,
  )
}

const register = (who: Signed, body: Record<string, unknown>) =>
  call(who, 'POST', '/api/queue-actions/register', { expectedCount: 1, ...body })

const scopeOf = (who: Signed, name: string) =>
  call(who, 'GET', `/api/queue-actions/delete-scope?${new URLSearchParams({ name })}`)

const connectionOf = async (who: Signed) => {
  const listed = await call(who, 'GET', '/api/connections')
  return { connectionId: String(listed.json.activeId ?? '1') }
}

const remove = async (who: Signed, body: Record<string, unknown>) =>
  call(who, 'POST', '/api/queue-actions/delete', { ...(await connectionOf(who)), ...body })

beforeAll(async () => {
  store = await createDatabase()
  const databases = await Promise.all(
    [0, 1].map(async () => {
      const database = await createDatabase('PHAROS_TEST_DBOS_PG_URL')
      await DBOS.migrate(database.url)
      return new DbosDatabase(
        database,
        new URL(database.url).pathname.slice(1),
        supportedSchemaVersions.max,
        'PHAROS_TEST_DBOS_PG_URL',
      )
    }),
  )
  live = databases[0] as DbosDatabase
  rejecting = databases[1] as DbosDatabase
  old = await createDbosDatabase(125, { workflowTables: true, queueTable: true })
  client = await DBOSClient.create({ systemDatabaseUrl: live.adminDatabaseUrl })
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
  })
  await inStore(async (c) => {
    for (const [name, role] of [
      ['vera', 'viewer'],
      ['oscar', 'operator'],
      ['rhea', 'admin'],
      ['olga', 'admin'],
    ] as const) {
      await c.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
        name,
        await hashPassword(password),
        role,
      ])
    }
  })
  admin = await signIn('admin', adminPassword)
  viewer = await signIn('vera', password)
  operator = await signIn('oscar', password)
  adminOnRejecting = await signIn('rhea', password)
  adminOnOld = await signIn('olga', password)

  const connect = async (name: string, database: DbosDatabase, users: readonly Signed[]) => {
    const read = await database.makeRole('read')
    const write = await database.makeRole('write')
    const saved = await call(admin, 'POST', '/api/connections', {
      name,
      readUrl: read.url,
      writeUrl: write.url,
    })
    expect(saved.status).toBe(201)
    for (const who of users) {
      expect(
        (await call(who, 'PUT', '/api/active-connection', { id: String(saved.json.id) })).status,
      ).toBe(200)
    }
    return write
  }
  await connect('live', live, [admin, operator, viewer])
  const rejectWrite = await connect('rejecting', rejecting, [adminOnRejecting])
  await connect('old', old, [adminOnOld])
  await rejecting.admin((c) => c.query(`REVOKE DELETE ON dbos.queues FROM ${rejectWrite.name}`))
}, 240_000)

afterAll(async () => {
  await client?.destroy()
  await server?.stop()
  await store?.drop()
  await live?.drop()
  await rejecting?.drop()
  await old?.drop()
})

describe('registering a queue', () => {
  it('stores it the way the DBOS client stores it, unbound, and audits the attempt and the outcome', async () => {
    const name = uniqueQueue()
    const reply = await register(admin, {
      name,
      concurrency: 10,
      workerConcurrency: 5,
      rateLimit: { limitPerPeriod: 100, periodSec: 60 },
      partitionConcurrency: 4,
      partitionWorkerConcurrency: 2,
      partitionRateLimit: { limitPerPeriod: 10, periodSec: 1.5 },
      minPollingIntervalMs: 250,
    })
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json).toEqual({
      outcome: 'succeeded',
      action: 'register_queue',
      queueName: name,
      alreadyRegistered: false,
      affected: 1,
    })
    expect(await storedQueue(live, name)).toEqual({
      name,
      concurrency: 10,
      worker_concurrency: 5,
      rate_limit_max: 100,
      rate_limit_period_sec: 60,
      partition_concurrency: 4,
      partition_worker_concurrency: 2,
      partition_rate_limit_max: 10,
      partition_rate_limit_period_sec: 1.5,
      polling_interval_sec: 0.25,
      application_name: null,
      priority_enabled: true,
    })
    const viaClient = await client.retrieveQueue(name)
    expect(viaClient).toMatchObject({
      name,
      concurrency: 10,
      workerConcurrency: 5,
      minPollingIntervalMs: 250,
    })
    const entries = await auditFor(name)
    expect(entries.map((entry) => entry.outcome)).toEqual(['attempted', 'succeeded'])
    expect(entries[1]).toMatchObject({
      actor: 'admin',
      actor_role: 'admin',
      action: 'register_queue',
      connection_name: 'live',
      target_ids: [name],
      parameters: {
        name,
        concurrency: 10,
        workerConcurrency: 5,
        rateLimit: 100,
        rateLimitPeriodSec: 60,
        partitionConcurrency: 4,
        partitionWorkerConcurrency: 2,
        partitionRateLimit: 10,
        partitionRateLimitPeriodSec: 1.5,
        minPollingIntervalMs: 250,
        expectedCount: 1,
        affected: 1,
      },
      message: null,
    })
  })

  it('stores a bare name with the DBOS defaults', async () => {
    const name = uniqueQueue()
    expect((await register(admin, { name })).status).toBe(200)
    expect(await storedQueue(live, name)).toMatchObject({
      concurrency: null,
      worker_concurrency: null,
      rate_limit_max: null,
      polling_interval_sec: 1,
      partition_concurrency: null,
      application_name: null,
    })
  })

  it('refuses a name that is already registered, leaves its settings alone and audits the failure', async () => {
    const name = uniqueQueue()
    await register(admin, { name, concurrency: 3 })
    const again = await register(admin, { name, concurrency: 99 })
    expect(again.status).toBe(502)
    expect(again.json.error).toBe('action_failed')
    expect(String(again.json.message)).toContain(`A queue named ${name} is already registered`)
    expect((await storedQueue(live, name))?.concurrency).toBe(3)
    const entries = await auditFor(name)
    expect(entries.map((entry) => entry.outcome)).toEqual([
      'attempted',
      'succeeded',
      'attempted',
      'failed',
    ])
    expect(entries[3]?.message).toContain('already registered')
  })

  it.each([
    [{ concurrency: 2, workerConcurrency: 3 }, 'Concurrency must be at least worker concurrency'],
    [{ concurrency: 0 }, 'whole number of at least 1'],
    [{ rateLimit: { limitPerPeriod: 5 } }, 'rateLimit must have'],
  ])('refuses %j before the client runs, audited, creating nothing', async (changes, words) => {
    const name = uniqueQueue()
    const reply = await register(admin, { name, ...changes })
    expect(reply.status).toBe(400)
    expect(reply.json.error).toBe('bad_request')
    expect(String(reply.json.message)).toContain(words)
    expect(await storedQueue(live, name)).toBeUndefined()
    expect((await auditFor(name)).map((entry) => entry.outcome)).toEqual(['refused'])
  })

  it('reports a retry of the same registration as already done, without writing again', async () => {
    const name = uniqueQueue()
    const body = { name, concurrency: 6, rateLimit: { limitPerPeriod: 3, periodSec: 0.07 } }
    const first = await register(admin, body)
    expect(first.json.alreadyRegistered).toBe(false)
    const retry = await register(admin, body)
    expect(retry.status, retry.text).toBe(200)
    expect(retry.json).toMatchObject({ outcome: 'succeeded', alreadyRegistered: true })
    expect((await storedQueue(live, name))?.concurrency).toBe(6)
  })

  it('does not report success when another registration landed between the check and the write', async () => {
    const name = uniqueQueue()
    const request = { name, parameters: { concurrency: 5, workerConcurrency: 2 } }
    const racing = {
      retrieveQueue: async (queueName: string) => {
        const found = await client.retrieveQueue(queueName)
        await live.admin((c) => insertQueues(c, [{ name: queueName, concurrency: 99 }]))
        return found
      },
      registerQueue: client.registerQueue.bind(client),
    }
    await expect(registerOnClient(racing, request)).rejects.toThrow(
      `Another registration of ${name} landed first`,
    )
    expect(await storedQueue(live, name)).toMatchObject({
      concurrency: 99,
      worker_concurrency: null,
    })
  })

  it('accepts the same settings when an identical registration landed first', async () => {
    const name = uniqueQueue()
    const request = { name, parameters: { concurrency: 5 } }
    const racing = {
      retrieveQueue: async (queueName: string) => {
        const found = await client.retrieveQueue(queueName)
        await live.admin((c) => insertQueues(c, [{ name: queueName, concurrency: 5 }]))
        return found
      },
      registerQueue: client.registerQueue.bind(client),
    }
    await expect(registerOnClient(racing, request)).resolves.toEqual({ existed: false })
  })

  it('names the refused action for a viewer who posts to the route with a trailing slash, audited', async () => {
    const name = uniqueQueue()
    const reply = await call(viewer, 'POST', '/api/queue-actions/register/', {
      name,
      expectedCount: 1,
    })
    expect(reply.status).toBe(403)
    expect(await storedQueue(live, name)).toBeUndefined()
    const entries = await auditFor(name)
    expect(entries.map((entry) => entry.outcome)).toEqual(['refused'])
    expect(entries[0]?.action).toBe('register_queue')
  })

  it('refuses a name that DBOS keeps for its internal queues', async () => {
    const reply = await register(admin, { name: '_dbos_mine' })
    expect(reply.status).toBe(400)
    expect(String(reply.json.message)).toContain('_dbos_')
  })

  it.each([
    ['an operator', () => operator],
    ['a viewer', () => viewer],
  ])('is refused for %s, audited as refused, creating nothing', async (_who, signed) => {
    const name = uniqueQueue()
    const reply = await register(signed(), { name })
    expect(reply.status).toBe(403)
    expect(await storedQueue(live, name)).toBeUndefined()
    const entries = await auditFor(name)
    expect(entries.map((entry) => entry.outcome)).toEqual(['refused'])
    expect(entries[0]?.action).toBe('register_queue')
    expect(entries[0]?.message).toContain('needs the admin role')
  })

  it('is refused on a database at schema 125 (synthetic here: the real 125 is the e2e ui-supported-v125 project), audited, creating nothing', async () => {
    const name = uniqueQueue()
    const reply = await register(adminOnOld, { name })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('actions_unsupported_schema')
    expect(await storedQueue(old, name)).toBeUndefined()
    expect((await auditFor(name)).map((entry) => entry.outcome)).toEqual(['refused'])
  })
})

describe('the count shown before a queue is deleted', () => {
  it('counts enqueued and pending workflows of that queue only, and names the bound application', async () => {
    const name = uniqueQueue()
    const other = uniqueQueue()
    await register(admin, { name })
    await live.admin((c) =>
      c.query("UPDATE dbos.queues SET application_name = 'shop-ts' WHERE name = $1", [name]),
    )
    await waitOn(name, 3, 1)
    await waitOn(other, 2)
    const reply = await scopeOf(admin, name)
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json).toEqual({
      name,
      application: 'shop-ts',
      enqueued: 2,
      pending: 1,
      waiting: 3,
      capped: false,
    })
  })

  it('does not count finished workflows', async () => {
    const name = uniqueQueue()
    await register(admin, { name })
    const [done] = await waitOn(name, 2)
    await live.admin((c) =>
      c.query("UPDATE dbos.workflow_status SET status = 'SUCCESS' WHERE workflow_uuid = $1", [
        done,
      ]),
    )
    expect((await scopeOf(admin, name)).json).toMatchObject({ enqueued: 1, pending: 0, waiting: 1 })
  })

  it('answers 404 for a queue that is not registered', async () => {
    const reply = await scopeOf(admin, uniqueQueue())
    expect(reply.status).toBe(404)
    expect(reply.json.error).toBe('not_found')
  })

  it('is kept from an operator and a viewer', async () => {
    const name = uniqueQueue()
    await register(admin, { name })
    expect((await scopeOf(operator, name)).status).toBe(403)
    expect((await scopeOf(viewer, name)).status).toBe(403)
  })

  it('is refused on a database at schema 125 (synthetic here; the real 125 is covered by the e2e v125 project)', async () => {
    const name = uniqueQueue()
    await old.admin((c) => insertQueues(c, [{ name }]))
    const reply = await scopeOf(adminOnOld, name)
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('actions_unsupported_schema')
  })
})

describe('deleting a queue', () => {
  it('deletes it when the person confirmed the number that are waiting, leaves the workflows, and audits both entries', async () => {
    const name = uniqueQueue()
    await register(admin, { name })
    const ids = await waitOn(name, 3, 1)
    const reply = await remove(admin, { name, expectedCount: 3 })
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json).toEqual({
      outcome: 'succeeded',
      action: 'delete_queue',
      queueName: name,
      waiting: 3,
      capped: false,
      note: null,
    })
    expect(await storedQueue(live, name)).toBeUndefined()
    expect(await statusOf(ids[0] as string)).toBe('PENDING')
    expect(await statusOf(ids[1] as string)).toBe('ENQUEUED')
    const entries = (await auditFor(name)).filter((entry) => entry.action === 'delete_queue')
    expect(entries.map((entry) => entry.outcome)).toEqual(['attempted', 'succeeded'])
    expect(entries[1]).toMatchObject({
      actor: 'admin',
      connection_name: 'live',
      target_ids: [name],
      parameters: { name, expectedCount: 3, enqueued: 2, pending: 1, waiting: 3, affected: 1 },
      message: null,
    })
  })

  it('deletes a queue with nothing waiting when the person confirmed zero', async () => {
    const name = uniqueQueue()
    await register(admin, { name })
    const reply = await remove(admin, { name, expectedCount: 0 })
    expect(reply.status, reply.text).toBe(200)
    expect(await storedQueue(live, name)).toBeUndefined()
  })

  it('refuses, deleting nothing, when the number waiting changed after the confirmation was shown', async () => {
    const name = uniqueQueue()
    await register(admin, { name })
    await waitOn(name, 3)
    const reply = await remove(admin, { name, expectedCount: 2 })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('count_changed')
    expect(reply.json.affected).toBe(3)
    expect(String(reply.json.message)).toContain('Nothing was deleted')
    expect(await storedQueue(live, name)).toBeDefined()
    const entries = (await auditFor(name)).filter((entry) => entry.action === 'delete_queue')
    expect(entries.map((entry) => entry.outcome)).toEqual(['refused'])
  })

  it('refuses, deleting nothing, a confirmation that was made on another connection, naming both', async () => {
    const name = uniqueQueue()
    await register(admin, { name })
    const other = await connectionOf(adminOnOld)
    const reply = await remove(admin, { name, expectedCount: 0, ...other })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('connection_changed')
    expect(String(reply.json.message)).toContain('old')
    expect(String(reply.json.message)).toContain('live')
    expect(await storedQueue(live, name)).toBeDefined()
    const entries = (await auditFor(name)).filter((entry) => entry.action === 'delete_queue')
    expect(entries.map((entry) => entry.outcome)).toEqual(['refused'])
  })

  it('answers 404 for a queue that is gone, audited as refused', async () => {
    const name = uniqueQueue()
    const reply = await remove(admin, { name, expectedCount: 0 })
    expect(reply.status).toBe(404)
    expect(reply.json.error).toBe('not_found')
    expect((await auditFor(name)).map((entry) => entry.outcome)).toEqual(['refused'])
  })

  it('keeps the queue name as the target of a refused bad request, audited', async () => {
    const name = uniqueQueue()
    const reply = await remove(admin, { name, expectedCount: -1 })
    expect(reply.status).toBe(400)
    const entries = await auditFor(name)
    expect(entries.map((entry) => entry.outcome)).toEqual(['refused'])
    expect(entries[0]?.action).toBe('delete_queue')
  })

  it('refuses Enqueue onto the internal queues of DBOS', async () => {
    const reply = await call(operator, 'POST', '/api/workflow-actions/enqueue', {
      requestId: randomUUID(),
      workflowName: 'x',
      queueName: '_dbos_internal_queue',
      arguments: '[]',
      expectedCount: 1,
    })
    expect(reply.status).toBe(400)
    expect(String(reply.json.message)).toContain('queueName must not start with _dbos_')
  })

  it.each([
    [{ expectedCount: 0 }, 'name must be'],
    [{ name: 'x' }, 'expectedCount'],
    [{ name: 'x', expectedCount: -1 }, 'expectedCount'],
  ])('refuses the body %j', async (body, words) => {
    const reply = await remove(admin, body)
    expect(reply.status).toBe(400)
    expect(String(reply.json.message)).toContain(words)
  })

  it.each([
    ['an operator', () => operator],
    ['a viewer', () => viewer],
  ])('is refused for %s, audited as refused, deleting nothing', async (_who, signed) => {
    const name = uniqueQueue()
    await register(admin, { name })
    const reply = await remove(signed(), { name, expectedCount: 0 })
    expect(reply.status).toBe(403)
    expect(await storedQueue(live, name)).toBeDefined()
    const entries = (await auditFor(name)).filter((entry) => entry.action === 'delete_queue')
    expect(entries.map((entry) => entry.outcome)).toEqual(['refused'])
    expect(entries[0]?.message).toContain('needs the admin role')
  })

  it('is refused on a database at schema 125 (synthetic here), audited, deleting nothing', async () => {
    const name = uniqueQueue()
    await old.admin((c) => insertQueues(c, [{ name }]))
    const reply = await remove(adminOnOld, { name, expectedCount: 0 })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('actions_unsupported_schema')
    expect((await storedQueue(old, name))?.name).toBe(name)
    expect((await auditFor(name)).map((entry) => entry.outcome)).toEqual(['refused'])
  })

  it('audits the failure and keeps the queue when the write credential may not delete', async () => {
    const name = uniqueQueue()
    await rejecting.admin((c) => insertQueues(c, [{ name }]))
    const reply = await remove(adminOnRejecting, { name, expectedCount: 0 })
    expect(reply.status).toBe(502)
    expect(reply.json.error).toBe('action_failed')
    expect(String(reply.json.message)).toContain('permission denied')
    expect((await storedQueue(rejecting, name))?.name).toBe(name)
    const entries = await auditFor(name)
    expect(entries.map((entry) => entry.outcome)).toEqual(['attempted', 'failed'])
    expect(entries[1]?.message).toContain('permission denied')
  })
})

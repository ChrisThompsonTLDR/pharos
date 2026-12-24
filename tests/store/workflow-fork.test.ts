import { DBOS, DBOSClient } from '@dbos-inc/dbos-sdk'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import { createDbosDatabase, DbosDatabase } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const operatorPassword = 'operator-password-123'
const created = Date.now() - 60_000

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Audit = {
  actor: string
  actor_id: string | null
  actor_role: string
  action: string
  connection_name: string | null
  target_ids: string[]
  parameters: Record<string, unknown>
  outcome: string
  message: string | null
}

let store: TestDatabase
let server: Server
let live: DbosDatabase
let idle: DbosDatabase
let rejecting: DbosDatabase
let old: DbosDatabase
let viewer: Signed
let operator: Signed
let operatorOnIdle: Signed
let operatorOnRejecting: Signed
let operatorOnOld: Signed
const secrets: string[] = []
const userIds = new Map<string, string>()
const runs = new Map<string, number>()

function expectActor(entries: readonly Audit[], username: string) {
  const id = userIds.get(username)
  expect(id, `no id for ${username}`).toBeDefined()
  expect(entries.length).toBeGreaterThan(0)
  for (const entry of entries) {
    expect(entry.actor_id, `${entry.outcome} entry`).toBe(id)
  }
}

const countRun = (key: string) => runs.set(key, (runs.get(key) ?? 0) + 1)
const ran = (id: string) => ({
  a: runs.get(`${id}:a`) ?? 0,
  b: runs.get(`${id}:b`) ?? 0,
  c: runs.get(`${id}:c`) ?? 0,
})

const stepOf = (letter: 'a' | 'b' | 'c') =>
  DBOS.registerStep(
    async () => {
      countRun(`${DBOS.workflowID}:${letter}`)
      return letter
    },
    { name: `counted_${letter}` },
  )
const stepA = stepOf('a')
const stepB = stepOf('b')
const stepC = stepOf('c')
const countedOrder = DBOS.registerWorkflow(
  async () => `${await stepA()}${await stepB()}${await stepC()}`,
  { name: 'forkable_order' },
)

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

async function inStore<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: store.url })
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

const auditSql = `SELECT actor, actor_id::text AS actor_id, actor_role, action, connection_name, target_ids, parameters, outcome, message
         FROM audit_log`

const auditFor = (id: string) =>
  inStore(
    async (c) =>
      (await c.query<Audit>(`${auditSql} WHERE $1 = ANY(target_ids) ORDER BY id`, [id])).rows,
  )

const allAudit = () => inStore(async (c) => (await c.query<Audit>(`${auditSql} ORDER BY id`)).rows)

type Row = {
  status: string
  queue_name: string | null
  application_version: string | null
  forked_from: string | null
  was_forked_from: boolean
  name: string
  inputs: string | null
}

async function rowOf(into: DbosDatabase, id: string): Promise<Row | undefined> {
  return into.admin(async (c) => {
    const result = await c.query<Row>(
      `SELECT ws.status, ws.queue_name, ws.application_version, ws.forked_from, ws.was_forked_from,
              ws.name, wi.inputs
         FROM dbos.workflow_status ws
         LEFT JOIN dbos.workflow_input wi ON wi.workflow_uuid = ws.workflow_uuid
        WHERE ws.workflow_uuid = $1`,
      [id],
    )
    return result.rows[0]
  })
}

async function countWorkflows(into: DbosDatabase): Promise<string | undefined> {
  return into.admin(
    async (c) =>
      (await c.query<{ n: string }>('SELECT count(*) AS n FROM dbos.workflow_status')).rows[0]?.n,
  )
}

async function stepsOf(into: DbosDatabase, id: string): Promise<number[]> {
  return into.admin(async (c) => {
    const result = await c.query<{ function_id: number }>(
      'SELECT function_id FROM dbos.operation_outputs WHERE workflow_uuid = $1 ORDER BY function_id',
      [id],
    )
    return result.rows.map((r) => r.function_id)
  })
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string) {
  const deadline = Date.now() + 30_000
  let last = await read()
  while (!done(last)) {
    if (Date.now() > deadline) {
      throw new Error(`${what} did not happen in 30 seconds; last seen ${JSON.stringify(last)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    last = await read()
  }
  return last
}

async function runToEnd(id: string) {
  await DBOS.startWorkflow(countedOrder, { workflowID: id })()
  await until(
    async () => (await rowOf(live, id))?.status,
    (s) => s === 'SUCCESS',
    `${id} finishing`,
  )
}

type Seed = { id: string; status: string; steps?: number; queue?: string | null }

async function seed(into: DbosDatabase, rows: readonly Seed[]) {
  await into.admin(async (c) => {
    for (const row of rows) {
      await c.query(
        `INSERT INTO dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name,
            executor_id, created_at, updated_at, started_at_epoch_ms, completed_at, recovery_attempts)
         VALUES ($1, $2, 'counted_order', $3, 'v1', 'fork-app', 'exec-9', $4, $4, $5, $6, 4)`,
        [
          row.id,
          row.status,
          row.queue === undefined ? null : row.queue,
          created,
          created + 10,
          ['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(row.status)
            ? created + 2_010
            : null,
        ],
      )
      await c.query('INSERT INTO dbos.workflow_input (workflow_uuid, inputs) VALUES ($1, $2)', [
        row.id,
        '{"json":[7]}',
      ])
      for (let step = 0; step < (row.steps ?? 3); step += 1) {
        await c.query(
          `INSERT INTO dbos.operation_outputs
             (workflow_uuid, function_id, function_name, output, started_at_epoch_ms, completed_at_epoch_ms)
           VALUES ($1, $2, $3, '"x"', $4, $5)`,
          [row.id, step, `counted_${'abc'[step] ?? 'z'}`, created + step, created + step + 1],
        )
      }
    }
  })
}

async function confirmed(who: Signed, id: string, extra: Record<string, unknown> = {}) {
  const seen = await call(who, 'GET', `/api/workflow-actions/fork?id=${encodeURIComponent(id)}`)
  expect(seen.status, seen.text).toBe(200)
  return call(who, 'POST', '/api/workflow-actions/fork', {
    id,
    startStep: 0,
    expectedCount: seen.json.affected,
    scope: seen.json.scope,
    ...extra,
  })
}

const unchecked = (who: Signed, body: Record<string, unknown>) =>
  call(who, 'POST', '/api/workflow-actions/fork', { scope: 'unchecked', startStep: 0, ...body })

beforeAll(async () => {
  store = await createDatabase()
  const databases = await Promise.all(
    [0, 1, 2].map(async () => {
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
  idle = databases[1] as DbosDatabase
  rejecting = databases[2] as DbosDatabase
  old = await createDbosDatabase(125, { workflowTables: true })
  DBOS.setConfig({
    name: 'fork-app',
    systemDatabaseUrl: live.adminDatabaseUrl,
    applicationVersion: 'v1',
  })
  await DBOS.launch()

  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
  })
  await inStore(async (c) => {
    for (const [name, password, role] of [
      ['vera', viewerPassword, 'viewer'],
      ['oscar', operatorPassword, 'operator'],
      ['ines', operatorPassword, 'operator'],
      ['orla', operatorPassword, 'operator'],
      ['olga', operatorPassword, 'operator'],
    ] as const) {
      await c.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
        name,
        await hashPassword(password),
        role,
      ])
    }
  })
  await inStore(async (c) => {
    const rows = await c.query<{ username: string; id: string }>(
      'SELECT username, id::text AS id FROM users',
    )
    for (const row of rows.rows) {
      userIds.set(row.username, row.id)
    }
  })
  const admin = await signIn('admin', adminPassword)
  viewer = await signIn('vera', viewerPassword)
  operator = await signIn('oscar', operatorPassword)
  operatorOnIdle = await signIn('ines', operatorPassword)
  operatorOnRejecting = await signIn('orla', operatorPassword)
  operatorOnOld = await signIn('olga', operatorPassword)

  const connect = async (name: string, database: DbosDatabase, users: readonly Signed[]) => {
    const read = await database.makeRole('read')
    const write = await database.makeRole('write')
    secrets.push(read.password, write.password)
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
  await connect('live', live, [viewer, operator])
  await connect('idle', idle, [operatorOnIdle])
  const rejectWrite = await connect('rejecting', rejecting, [operatorOnRejecting])
  await connect('old', old, [operatorOnOld])
  await rejecting.admin((c) =>
    c.query(`REVOKE INSERT ON dbos.workflow_status FROM ${rejectWrite.name}`),
  )
}, 240_000)

afterAll(async () => {
  await DBOS.shutdown()
  await server?.stop()
  await store?.drop()
  await live?.drop()
  await idle?.drop()
  await rejecting?.drop()
  await old?.drop()
})

describe('forking a workflow', () => {
  it('creates a new workflow that copies the steps before the chosen one, runs from it, and leaves the original unchanged', async () => {
    const id = 'fork-from-c'
    await runToEnd(id)
    expect(ran(id)).toEqual({ a: 1, b: 1, c: 1 })
    const originalSteps = await stepsOf(live, id)
    expect(originalSteps).toEqual([0, 1, 2])
    const originalRow = await rowOf(live, id)

    const reply = await confirmed(operator, id, { startStep: 2 })
    expect(reply.status, reply.text).toBe(200)
    const newId = String(reply.json.newWorkflowId)
    expect(newId).not.toBe(id)
    expect(reply.json).toMatchObject({
      outcome: 'succeeded',
      action: 'fork',
      workflowId: id,
      affected: 1,
      startStep: 2,
    })

    await until(
      async () => (await rowOf(live, newId))?.status,
      (s) => s === 'SUCCESS',
      'the fork finishing',
    )
    expect(ran(newId)).toEqual({ a: 0, b: 0, c: 1 })
    expect(ran(id)).toEqual({ a: 1, b: 1, c: 1 })
    expect(await stepsOf(live, newId)).toEqual([0, 1, 2])

    expect(await stepsOf(live, id)).toEqual(originalSteps)
    const after = await rowOf(live, id)
    expect(after).toMatchObject({ status: 'SUCCESS', was_forked_from: true })
    expect(after?.queue_name).toBe(originalRow?.queue_name)
    expect(await rowOf(live, newId)).toMatchObject({
      forked_from: id,
      name: 'forkable_order',
      application_version: 'v1',
      inputs: originalRow?.inputs,
    })

    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
    expectActor(entries, 'oscar')
    expect(entries[1]).toMatchObject({
      actor: 'oscar',
      actor_role: 'operator',
      action: 'fork',
      connection_name: 'live',
      target_ids: [id],
      parameters: { startStep: 2, expectedCount: 1, affected: 1, newWorkflowId: newId },
      message: null,
    })
  })

  it('forks from the beginning, where nothing is copied and every step runs again under the new id', async () => {
    const id = 'fork-from-start'
    await runToEnd(id)
    const reply = await confirmed(operator, id)
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json.startStep).toBe(0)
    const newId = String(reply.json.newWorkflowId)
    await until(
      async () => ran(newId),
      (r) => r.a === 1 && r.b === 1 && r.c === 1,
      'every step of the fork running',
    )
    expect(ran(id)).toEqual({ a: 1, b: 1, c: 1 })
    expect((await rowOf(live, id))?.status).toBe('SUCCESS')
  })

  it('forks a workflow numbered from 1 at its first stored step, which copies nothing', async () => {
    const id = 'fork-numbered-from-one'
    await seed(idle, [{ id, status: 'SUCCESS', steps: 0 }])
    await idle.admin((c) =>
      c.query(
        `INSERT INTO dbos.operation_outputs (workflow_uuid, function_id, function_name, output)
         VALUES ($1, 1, 'counted_a', '"x"'), ($1, 2, 'counted_b', '"x"')`,
        [id],
      ),
    )
    const reply = await confirmed(operatorOnIdle, id, { startStep: 1 })
    expect(reply.status, reply.text).toBe(200)
    expect(await stepsOf(idle, String(reply.json.newWorkflowId))).toEqual([])
    expect(await stepsOf(idle, id)).toEqual([1, 2])
  })

  it('puts the fork on the version and queue the person chose and it stays enqueued when no executor serves it', async () => {
    const id = 'fork-elsewhere'
    await seed(idle, [{ id, status: 'SUCCESS', queue: 'payments' }])
    const reply = await confirmed(operatorOnIdle, id, {
      startStep: 1,
      applicationVersion: 'nobody-runs-this',
      queueName: 'other-queue',
    })
    expect(reply.status, reply.text).toBe(200)
    const newId = String(reply.json.newWorkflowId)
    expect(reply.json).toMatchObject({
      statusAfter: 'ENQUEUED',
      queueAfter: 'other-queue',
      applicationVersionAfter: 'nobody-runs-this',
    })
    expect(await rowOf(idle, newId)).toMatchObject({
      status: 'ENQUEUED',
      queue_name: 'other-queue',
      application_version: 'nobody-runs-this',
    })
    expect(await rowOf(idle, id)).toMatchObject({
      queue_name: 'payments',
      application_version: 'v1',
    })
    const entries = await auditFor(id)
    expect(entries[1]?.parameters).toMatchObject({
      startStep: 1,
      applicationVersion: 'nobody-runs-this',
      queueName: 'other-queue',
    })
  })

  it('keeps the original queue and version when none is chosen, and uses the internal queue when it had none', async () => {
    await seed(idle, [
      { id: 'fork-inherit-a', status: 'SUCCESS', queue: 'payments' },
      { id: 'fork-inherit-b', status: 'SUCCESS' },
    ])
    const a = await confirmed(operatorOnIdle, 'fork-inherit-a')
    const b = await confirmed(operatorOnIdle, 'fork-inherit-b')
    expect(await rowOf(idle, String(a.json.newWorkflowId))).toMatchObject({
      queue_name: 'payments',
      application_version: 'v1',
    })
    expect(await rowOf(idle, String(b.json.newWorkflowId))).toMatchObject({
      queue_name: '_dbos_internal_queue',
    })
  })

  it.each([['SUCCESS'], ['ERROR'], ['CANCELLED'], ['PENDING'], ['ENQUEUED'], ['SUSPENDED']])(
    'forks a %s workflow, because Fork applies in any state, and does not change it',
    async (status) => {
      const id = `fork-state-${status}`
      await seed(idle, [{ id, status }])
      const reply = await confirmed(operatorOnIdle, id, { startStep: 1 })
      expect(reply.status, reply.text).toBe(200)
      expect((await rowOf(idle, id))?.status).toBe(status)
      expect(await stepsOf(idle, id)).toEqual([0, 1, 2])
      expect((await rowOf(idle, String(reply.json.newWorkflowId)))?.forked_from).toBe(id)
    },
  )

  it('offers the stored steps with their names and says what the original is', async () => {
    const id = 'fork-choices'
    await seed(idle, [{ id, status: 'SUCCESS', queue: 'payments' }])
    const seen = await call(operatorOnIdle, 'GET', `/api/workflow-actions/fork?id=${id}`)
    expect(seen.json).toMatchObject({
      workflowId: id,
      affected: 1,
      name: 'counted_order',
      queue: 'payments',
      applicationName: 'fork-app',
      applicationVersion: 'v1',
      stepsTruncated: false,
      steps: [
        { id: 0, name: 'counted_a' },
        { id: 1, name: 'counted_b' },
        { id: 2, name: 'counted_c' },
      ],
    })
  })

  it('names the registered queues, so the form can warn about a name that is not one', async () => {
    const id = 'fork-queues'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    await idle.admin((c) =>
      c.query("INSERT INTO dbos.queues (name) VALUES ('registered-q') ON CONFLICT DO NOTHING"),
    )
    const seen = await call(operatorOnIdle, 'GET', `/api/workflow-actions/fork?id=${id}`)
    expect(seen.json.queues).toContain('registered-q')
    expect(seen.json.queuesTruncated).toBe(false)
  })

  it('refuses a step the workflow does not have, creates nothing and audits the refusal', async () => {
    const id = 'fork-step-past-range'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    const before = await countWorkflows(idle)
    const reply = await confirmed(operatorOnIdle, id, { startStep: 30 })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('unknown_step')
    expect(String(reply.json.message)).toContain('Step 30 is not a step of this workflow')
    expect(await countWorkflows(idle)).toBe(before)
    expect(await rowOf(idle, id)).toMatchObject({ was_forked_from: false })
    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['refused'])
    expectActor(entries, 'ines')
    expect(entries[0]?.parameters).toMatchObject({ startStep: 30 })
  })

  it('refuses a malformed step, version or queue, audited, creating nothing', async () => {
    const id = 'fork-bad-input'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    const before = (await allAudit()).length
    const workflows = await countWorkflows(idle)
    const bad: Record<string, unknown>[] = [
      { startStep: -1 },
      { startStep: 1.5 },
      { startStep: '2' },
      { startStep: null },
      { startStep: 2_147_483_648 },
      { applicationVersion: '' },
      { applicationVersion: 7 },
      { queueName: '' },
      { queueName: 'a\u0000b' },
    ]
    for (const extra of bad) {
      const reply = await unchecked(operatorOnIdle, { id, expectedCount: 1, ...extra })
      expect(reply.status, JSON.stringify(extra)).toBe(400)
      expect(reply.json.error).toBe('bad_request')
    }
    expect((await allAudit()).length).toBe(before + bad.length)
    expect(await countWorkflows(idle)).toBe(workflows)
  })

  it('refuses a request without a step, audited, creating nothing', async () => {
    const id = 'fork-no-step'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    const workflows = await countWorkflows(idle)
    const reply = await call(operatorOnIdle, 'POST', '/api/workflow-actions/fork', {
      id,
      expectedCount: 1,
      scope: 'unchecked',
    })
    expect(reply.status).toBe(400)
    expect(reply.json.error).toBe('bad_request')
    expect(String(reply.json.message)).toContain('startStep is required')
    expect(await countWorkflows(idle)).toBe(workflows)
    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['refused'])
    expectActor(entries, 'ines')
  })

  it('refuses a confirmation when the workflow changed after it was shown', async () => {
    const id = 'fork-changed-under-you'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    const seen = await call(operatorOnIdle, 'GET', `/api/workflow-actions/fork?id=${id}`)
    await idle.admin((c) =>
      c.query(
        'UPDATE dbos.workflow_status SET updated_at = updated_at + 1 WHERE workflow_uuid = $1',
        [id],
      ),
    )
    const before = await countWorkflows(idle)
    const reply = await call(operatorOnIdle, 'POST', '/api/workflow-actions/fork', {
      id,
      startStep: 0,
      expectedCount: 1,
      scope: seen.json.scope,
    })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('count_changed')
    expect(await countWorkflows(idle)).toBe(before)
  })

  it('refuses a confirmation for another count than one, audited', async () => {
    const id = 'fork-stale-count'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    const reply = await unchecked(operatorOnIdle, { id, expectedCount: 2 })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('count_changed')
    expect((await auditFor(id)).map((e) => e.outcome)).toEqual(['refused'])
  })

  it('refuses a workflow that does not exist', async () => {
    const reply = await unchecked(operatorOnIdle, { id: 'wf-ghost', expectedCount: 1 })
    expect(reply.status).toBe(404)
    expect(reply.json.error).toBe('not_found')
  })

  it('is refused for a viewer by the server, creates nothing and is audited as refused', async () => {
    const id = 'fork-viewer'
    await seed(live, [{ id, status: 'SUCCESS' }])
    const before = await countWorkflows(live)
    const reply = await unchecked(viewer, { id, expectedCount: 1 })
    expect(reply.status).toBe(403)
    expect(await countWorkflows(live)).toBe(before)
    const entries = await auditFor(id)
    expect(entries).toHaveLength(1)
    expectActor(entries, 'vera')
    expect(entries[0]).toMatchObject({ actor: 'vera', action: 'fork', outcome: 'refused' })
    expect(entries[0]?.message).toMatch(/operator role/)
  })

  it('shows the person the error when the database rejects the write, creates nothing and audits the failure', async () => {
    const id = 'fork-rejected'
    await seed(rejecting, [{ id, status: 'SUCCESS' }])
    const before = await countWorkflows(rejecting)
    const reply = await confirmed(operatorOnRejecting, id)
    expect(reply.status, reply.text).toBe(502)
    expect(reply.json.error).toBe('action_failed')
    expect(String(reply.json.message)).toMatch(/not allowed to change the DBOS database/)
    expect(await countWorkflows(rejecting)).toBe(before)
    expect((await rowOf(rejecting, id))?.was_forked_from).toBe(false)
    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'failed'])
    expectActor(entries, 'orla')
    expect(entries[1]).toMatchObject({
      actor: 'orla',
      action: 'fork',
      connection_name: 'rejecting',
    })
    expect(entries[1]?.message).toBe(reply.json.message)
  })
})

describe('on a schema 125 database', () => {
  const reason = 'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.'

  it('refuses a fork with the reason, creates nothing and audits it', async () => {
    const id = 'old-fork'
    await old.admin(async (c) => {
      await c.query(
        `INSERT INTO dbos.workflow_status (workflow_uuid, status, name, created_at, updated_at)
         VALUES ($1, 'SUCCESS', 'x', $2, $2)`,
        [id, created],
      )
    })
    const before = await countWorkflows(old)
    const scope = await call(operatorOnOld, 'GET', `/api/workflow-actions/fork?id=${id}`)
    expect(scope.status).toBe(409)
    expect(scope.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    const reply = await unchecked(operatorOnOld, { id, expectedCount: 1 })
    expect(reply.status).toBe(409)
    expect(reply.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    expect(await countWorkflows(old)).toBe(before)
    const entries = await auditFor(id)
    expect(entries).toHaveLength(1)
    expectActor(entries, 'olga')
    expect(entries[0]).toMatchObject({ action: 'fork', outcome: 'refused', message: reason })
  })

  it('the SDK fork does not need suspend_key', async () => {
    const alone = await createDatabase('PHAROS_TEST_DBOS_PG_URL')
    try {
      await DBOS.migrate(alone.url)
      const database = new DbosDatabase(
        alone,
        new URL(alone.url).pathname.slice(1),
        supportedSchemaVersions.max,
        'PHAROS_TEST_DBOS_PG_URL',
      )
      await database.admin((c) =>
        c.query('ALTER TABLE dbos.workflow_status DROP COLUMN suspend_key CASCADE'),
      )
      await seed(database, [{ id: 'sdk-no-suspend-key', status: 'SUCCESS' }])
      const client = await DBOSClient.create({ systemDatabaseUrl: alone.url })
      try {
        const forked = await client.forkWorkflow('sdk-no-suspend-key', 1, {
          newWorkflowID: 'sdk-no-suspend-key-fork',
        })
        expect(forked).toBe('sdk-no-suspend-key-fork')
      } finally {
        await client.destroy()
      }
      expect(await stepsOf(database, 'sdk-no-suspend-key-fork')).toEqual([0])
    } finally {
      await alone.drop()
    }
  })
})

describe('what the audit log and the replies hold', () => {
  it('never puts a database credential in an audit entry or the server log', async () => {
    const rows = JSON.stringify(await allAudit())
    for (const secret of secrets) {
      expect(rows).not.toContain(secret)
      expect(server.output()).not.toContain(secret)
    }
  })
})

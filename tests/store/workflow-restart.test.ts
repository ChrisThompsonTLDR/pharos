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
const runs = new Map<string, number>()
const released = new Set<string>()

const countRun = (key: string) => runs.set(key, (runs.get(key) ?? 0) + 1)
const ran = (id: string) => ({
  a: runs.get(`${id}:a`) ?? 0,
  b: runs.get(`${id}:b`) ?? 0,
  c: runs.get(`${id}:c`) ?? 0,
})

const stepA = DBOS.registerStep(
  async (id: string) => {
    countRun(`${id}:a`)
    return 'a'
  },
  { name: 'counted_a' },
)
const stepB = DBOS.registerStep(
  async (id: string) => {
    countRun(`${id}:b`)
    return 'b'
  },
  { name: 'counted_b' },
)
const stepC = DBOS.registerStep(
  async (id: string) => {
    countRun(`${id}:c`)
    return 'c'
  },
  { name: 'counted_c' },
)
const countedOrder = DBOS.registerWorkflow(
  async (id: string, cancelAfterB: boolean) => {
    const first = await stepA(id)
    const second = await stepB(id)
    if (cancelAfterB && !released.has(id)) {
      // Since SDK 5.8.0 DBOS.cancelWorkflow refuses to cancel its own workflow; a client does not.
      const client = await DBOSClient.create({ systemDatabaseUrl: live.adminDatabaseUrl })
      try {
        await client.cancelWorkflow(DBOS.workflowID as string)
      } finally {
        await client.destroy()
      }
    }
    return `${first}${second}${await stepC(id)}`
  },
  { name: 'counted_order' },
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

async function auditFor(id: string): Promise<Audit[]> {
  return inStore(async (c) => {
    const result = await c.query<Audit>(
      `SELECT actor, actor_role, action, connection_name, target_ids, parameters, outcome, message
         FROM audit_log WHERE $1 = ANY(target_ids) ORDER BY id`,
      [id],
    )
    return result.rows
  })
}

async function allAudit(): Promise<Audit[]> {
  return inStore(async (c) => {
    const result = await c.query<Audit>(
      `SELECT actor, actor_role, action, connection_name, target_ids, parameters, outcome, message
         FROM audit_log ORDER BY id`,
    )
    return result.rows
  })
}

type Row = {
  status: string
  queue_name: string | null
  output: string | null
  error: string | null
  completed_at: string | null
  started_at_epoch_ms: string | null
  recovery_attempts: string
  suspend_key?: string | null
}

async function rowOf(into: DbosDatabase, id: string): Promise<Row | undefined> {
  return into.admin(async (c) => {
    const result = await c.query<Row>(
      `SELECT status, queue_name, output, error, completed_at, started_at_epoch_ms, recovery_attempts
         FROM dbos.workflow_status WHERE workflow_uuid = $1`,
      [id],
    )
    return result.rows[0]
  })
}

async function outputsOf(into: DbosDatabase, id: string): Promise<(string | null)[]> {
  return into.admin(async (c) => {
    const result = await c.query<{ output: string | null }>(
      'SELECT output FROM dbos.workflow_output WHERE workflow_uuid = $1',
      [id],
    )
    return result.rows.map((r) => r.output)
  })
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

async function runToEnd(id: string, cancelAfterB: boolean, status: string) {
  await DBOS.startWorkflow(countedOrder, { workflowID: id })(id, cancelAfterB)
  await until(
    async () => (await rowOf(live, id))?.status,
    (s) => s === status,
    `${id} reaching ${status}`,
  )
}

type Seed = { id: string; status: string; steps?: number; queue?: string | null }

async function seed(into: DbosDatabase, rows: readonly Seed[]) {
  await into.admin(async (c) => {
    for (const row of rows) {
      await c.query(
        `INSERT INTO dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name,
            executor_id, created_at, updated_at, started_at_epoch_ms, completed_at,
            output, error, recovery_attempts)
         VALUES ($1, $2, 'counted_order', $3, 'v1', 'restart-app', 'exec-9', $4, $4, $5, $6, $7, $8, 4)`,
        [
          row.id,
          row.status,
          row.queue === undefined ? null : row.queue,
          created,
          created + 10,
          ['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(row.status)
            ? created + 2_010
            : null,
          null,
          row.status === 'ERROR' ? '{"name":"Error","message":"boom"}' : null,
        ],
      )
      if (row.status === 'SUCCESS') {
        await c.query('INSERT INTO dbos.workflow_output (workflow_uuid, output) VALUES ($1, $2)', [
          row.id,
          '"abc"',
        ])
      }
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

async function confirmed(
  who: Signed,
  action: 'resume' | 'rewind',
  id: string,
  extra: Record<string, unknown> = {},
) {
  const seen = await call(
    who,
    'GET',
    `/api/workflow-actions/${action}?id=${encodeURIComponent(id)}`,
  )
  expect(seen.status, seen.text).toBe(200)
  return call(who, 'POST', `/api/workflow-actions/${action}`, {
    id,
    ...(action === 'rewind' ? { startStep: 0 } : {}),
    expectedCount: seen.json.affected,
    scope: seen.json.scope,
    ...extra,
  })
}

const unchecked = (who: Signed, action: 'resume' | 'rewind', body: Record<string, unknown>) =>
  call(who, 'POST', `/api/workflow-actions/${action}`, {
    scope: 'unchecked',
    ...(action === 'rewind' ? { startStep: 0 } : {}),
    ...body,
  })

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
    name: 'restart-app',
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
    c.query(`REVOKE UPDATE ON dbos.workflow_status FROM ${rejectWrite.name}`),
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

describe('resuming a workflow', () => {
  it('continues a canceled workflow from its last completed step without running the earlier steps again', async () => {
    const id = 'resume-canceled'
    await runToEnd(id, true, 'CANCELLED')
    expect(ran(id)).toEqual({ a: 1, b: 1, c: 0 })
    expect(await stepsOf(live, id)).toEqual([0, 1])

    released.add(id)
    const reply = await confirmed(operator, 'resume', id)
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json).toMatchObject({
      outcome: 'succeeded',
      action: 'resume',
      workflowId: id,
      affected: 1,
    })

    await until(
      async () => (await rowOf(live, id))?.status,
      (s) => s === 'SUCCESS',
      'the resumed workflow finishing',
    )
    expect(ran(id)).toEqual({ a: 1, b: 1, c: 1 })
    expect(await outputsOf(live, id)).toEqual(['{"json":"abc","__dbos_serializer":"superjson"}'])
    const detail = await call(operator, 'GET', `/api/workflow-detail?id=${id}`)
    expect((detail.json.workflow as { status: string }).status).toBe('SUCCESS')

    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
    expect(entries[1]).toMatchObject({
      actor: 'oscar',
      actor_role: 'operator',
      action: 'resume',
      connection_name: 'live',
      target_ids: [id],
      parameters: { expectedCount: 1, affected: 1 },
      message: null,
    })
  })

  it.each([
    ['CANCELLED', 'payments'],
    ['CANCELLED', null],
    ['MAX_RECOVERY_ATTEMPTS_EXCEEDED', null],
  ])(
    'puts a %s workflow back in line under the same id and keeps its steps (queue %s)',
    async (status, queue) => {
      const id = `resume-state-${status}-${queue ?? 'none'}`
      await seed(idle, [{ id, status, queue }])
      const reply = await confirmed(operatorOnIdle, 'resume', id)
      expect(reply.status, reply.text).toBe(200)
      const row = await rowOf(idle, id)
      expect(row).toMatchObject({
        status: 'ENQUEUED',
        queue_name: queue ?? '_dbos_internal_queue',
        completed_at: null,
        started_at_epoch_ms: null,
        recovery_attempts: '0',
      })
      expect(await stepsOf(idle, id)).toEqual([0, 1, 2])
    },
  )

  it('refuses a failed workflow, because the SDK leaves ERROR alone, and says to use Rewind', async () => {
    const id = 'resume-error'
    await seed(idle, [{ id, status: 'ERROR' }])
    const reply = await unchecked(operatorOnIdle, 'resume', { id, expectedCount: 1 })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('not_applicable')
    expect(String(reply.json.message)).toContain('use Rewind to run it again')
    expect((await rowOf(idle, id))?.status).toBe('ERROR')
    const entries = await auditFor(id)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ action: 'resume', outcome: 'refused', actor: 'ines' })
  })

  it('shows that the SDK itself does nothing to a workflow in ERROR or SUCCESS, the premise of that refusal', async () => {
    await seed(idle, [
      { id: 'sdk-error', status: 'ERROR' },
      { id: 'sdk-success', status: 'SUCCESS' },
    ])
    const client = await DBOSClient.create({ systemDatabaseUrl: idle.adminDatabaseUrl })
    try {
      await client.resumeWorkflow('sdk-error')
      await client.resumeWorkflow('sdk-success')
    } finally {
      await client.destroy()
    }
    expect((await rowOf(idle, 'sdk-error'))?.status).toBe('ERROR')
    expect((await rowOf(idle, 'sdk-success'))?.status).toBe('SUCCESS')
  })

  it.each([['SUCCESS'], ['PENDING'], ['ENQUEUED'], ['DELAYED'], ['SUSPENDED']])(
    'refuses a %s workflow, changes nothing and audits the refusal',
    async (status) => {
      const id = `resume-refused-${status}`
      await seed(idle, [{ id, status }])
      const reply = await unchecked(operatorOnIdle, 'resume', { id, expectedCount: 1 })
      expect(reply.status).toBe(409)
      expect(reply.json.error).toBe('not_applicable')
      expect(String(reply.json.message)).toContain(status)
      expect((await rowOf(idle, id))?.status).toBe(status)
      expect((await auditFor(id)).map((e) => e.outcome)).toEqual(['refused'])
    },
  )
})

describe('rewinding a workflow', () => {
  it('re-runs a finished workflow under the same id from the chosen step and leaves the earlier steps alone', async () => {
    const id = 'rewind-from-c'
    await runToEnd(id, false, 'SUCCESS')
    expect(ran(id)).toEqual({ a: 1, b: 1, c: 1 })
    const cStep = await live.admin(
      async (c) =>
        (
          await c.query<{ function_id: number }>(
            "SELECT function_id FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name = 'counted_c'",
            [id],
          )
        ).rows[0]?.function_id,
    )
    expect(cStep).toBe(2)

    const reply = await confirmed(operator, 'rewind', id, { startStep: cStep })
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json).toEqual({
      outcome: 'succeeded',
      action: 'rewind',
      workflowId: id,
      affected: 1,
      startStep: 2,
      statusAfter: null,
      note: null,
    })
    await until(
      async () => ran(id).c,
      (c) => c === 2,
      'the rewound step running again',
    )
    await until(
      async () => (await rowOf(live, id))?.status,
      (s) => s === 'SUCCESS',
      'the rewound workflow finishing',
    )
    expect(ran(id)).toEqual({ a: 1, b: 1, c: 2 })
    expect(await stepsOf(live, id)).toEqual([0, 1, 2])
    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
    expect(entries[1]).toMatchObject({
      actor: 'oscar',
      action: 'rewind',
      target_ids: [id],
      parameters: { startStep: 2, expectedCount: 1, affected: 1 },
    })
  })

  it('re-runs everything when the beginning (step 0) is chosen', async () => {
    const id = 'rewind-from-start'
    await runToEnd(id, false, 'SUCCESS')
    const reply = await confirmed(operator, 'rewind', id)
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json.startStep).toBe(0)
    await until(
      async () => ran(id),
      (r) => r.a === 2 && r.b === 2 && r.c === 2,
      'every step running again',
    )
    await until(
      async () => (await rowOf(live, id))?.status,
      (s) => s === 'SUCCESS',
      'the rewound workflow finishing',
    )
  })

  it.each([
    ['SUCCESS', 1],
    ['ERROR', 0],
    ['CANCELLED', 2],
    ['MAX_RECOVERY_ATTEMPTS_EXCEEDED', 1],
  ])(
    'turns a %s workflow into an enqueued one from step %i: the later steps and the result are gone',
    async (status, from) => {
      const id = `rewind-state-${status}`
      await seed(idle, [{ id, status }])
      const reply = await confirmed(operatorOnIdle, 'rewind', id, { startStep: from })
      expect(reply.status, reply.text).toBe(200)
      const row = await rowOf(idle, id)
      expect(row).toMatchObject({
        status: 'ENQUEUED',
        queue_name: '_dbos_internal_queue',
        output: null,
        error: null,
        completed_at: null,
        started_at_epoch_ms: null,
        recovery_attempts: '0',
      })
      expect(await stepsOf(idle, id)).toEqual([0, 1, 2].filter((step) => step < from))
      expect(await outputsOf(idle, id)).toEqual([])
    },
  )

  it.each([['PENDING'], ['ENQUEUED'], ['DELAYED'], ['SUSPENDED']])(
    'refuses a %s workflow with "cancel it first" and changes nothing',
    async (status) => {
      const id = `rewind-refused-${status}`
      await seed(idle, [{ id, status }])
      const reply = await unchecked(operatorOnIdle, 'rewind', {
        id,
        expectedCount: 1,
        startStep: 0,
      })
      expect(reply.status).toBe(409)
      expect(reply.json.error).toBe('not_applicable')
      expect(String(reply.json.message)).toContain('cancel it first')
      expect((await rowOf(idle, id))?.status).toBe(status)
      expect(await stepsOf(idle, id)).toEqual([0, 1, 2])
      expect((await auditFor(id)).map((e) => e.outcome)).toEqual(['refused'])
    },
  )

  it('refuses a rewind without a step, audited, because the step is required', async () => {
    const id = 'rewind-no-step'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    const reply = await call(operatorOnIdle, 'POST', '/api/workflow-actions/rewind', {
      id,
      expectedCount: 1,
      scope: 'unchecked',
    })
    expect(reply.status).toBe(400)
    expect(reply.json.error).toBe('bad_request')
    expect(String(reply.json.message)).toContain('startStep is required')
    expect((await rowOf(idle, id))?.status).toBe('SUCCESS')
    expect(await stepsOf(idle, id)).toEqual([0, 1, 2])
    expect((await auditFor(id)).map((e) => e.outcome)).toEqual(['refused'])
  })

  it('refuses a step that is not a whole number from zero, audited, and changes nothing', async () => {
    const id = 'rewind-bad-step'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    const before = (await allAudit()).length
    const bad = [-1, 1.5, '2', null, 2_147_483_648]
    for (const startStep of bad) {
      const reply = await unchecked(operatorOnIdle, 'rewind', { id, expectedCount: 1, startStep })
      expect(reply.status, String(startStep)).toBe(400)
      expect(reply.json.error).toBe('bad_request')
    }
    expect((await allAudit()).length).toBe(before + bad.length)
    const entries = await auditFor(id)
    expect(entries).toHaveLength(bad.length)
    expect(entries.every((e) => e.outcome === 'refused' && e.action === 'rewind')).toBe(true)
    expect((await rowOf(idle, id))?.status).toBe('SUCCESS')
    expect(await stepsOf(idle, id)).toEqual([0, 1, 2])
  })

  it('refuses a step the workflow does not have, because the SDK would delete the result and replay everything', async () => {
    const id = 'rewind-step-past-range'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    const reply = await confirmed(operatorOnIdle, 'rewind', id, { startStep: 30 })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('unknown_step')
    expect(String(reply.json.message)).toContain('Step 30 is not a step of this workflow')
    expect(String(reply.json.message)).toContain('start at 0 and end at 2')
    expect((await rowOf(idle, id))?.status).toBe('SUCCESS')
    expect(await stepsOf(idle, id)).toEqual([0, 1, 2])
    expect(await outputsOf(idle, id)).toEqual(['"abc"'])
    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['refused'])
    expect(entries[0]?.parameters).toMatchObject({ startStep: 30 })
  })

  it('offers the stored steps with their names and accepts any of them, and the beginning', async () => {
    const id = 'rewind-choices'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    const seen = await call(operatorOnIdle, 'GET', `/api/workflow-actions/rewind?id=${id}`)
    expect(seen.json.steps).toEqual([
      { id: 0, name: 'counted_a' },
      { id: 1, name: 'counted_b' },
      { id: 2, name: 'counted_c' },
    ])
    expect(seen.json.stepsTruncated).toBe(false)
    const reply = await confirmed(operatorOnIdle, 'rewind', id, { startStep: 1 })
    expect(reply.status, reply.text).toBe(200)
    expect(await stepsOf(idle, id)).toEqual([0])
  })

  it('treats the first stored step of a workflow numbered from 1 as the beginning, and 0 too', async () => {
    const id = 'rewind-from-one'
    await seed(idle, [{ id, status: 'SUCCESS', steps: 0 }])
    await idle.admin((c) =>
      c.query(
        `INSERT INTO dbos.operation_outputs (workflow_uuid, function_id, function_name, output)
         VALUES ($1, 1, 'counted_a', '"x"'), ($1, 2, 'counted_b', '"x"')`,
        [id],
      ),
    )
    const reply = await confirmed(operatorOnIdle, 'rewind', id, { startStep: 1 })
    expect(reply.status, reply.text).toBe(200)
    expect(await stepsOf(idle, id)).toEqual([])
  })

  it('refuses a confirmation when the workflow changed after it was shown, even if the count is still one', async () => {
    const id = 'rewind-changed-under-you'
    await seed(idle, [{ id, status: 'SUCCESS' }])
    const seen = await call(operatorOnIdle, 'GET', `/api/workflow-actions/rewind?id=${id}`)
    await idle.admin((c) =>
      c.query(
        'UPDATE dbos.workflow_status SET updated_at = updated_at + 1 WHERE workflow_uuid = $1',
        [id],
      ),
    )
    const reply = await call(operatorOnIdle, 'POST', '/api/workflow-actions/rewind', {
      id,
      expectedCount: 1,
      scope: seen.json.scope,
      startStep: 0,
    })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('count_changed')
    expect(String(reply.json.message)).toContain('changed after the confirmation')
    expect((await rowOf(idle, id))?.status).toBe('SUCCESS')
    expect(await stepsOf(idle, id)).toEqual([0, 1, 2])
  })

  it('the SDK refuses to rewind a workflow that is still active, which is why the server says to cancel it', async () => {
    await seed(idle, [{ id: 'sdk-active', status: 'PENDING' }])
    const client = await DBOSClient.create({ systemDatabaseUrl: idle.adminDatabaseUrl })
    try {
      await expect(client.rewindWorkflow('sdk-active')).rejects.toThrow(/cancel it first/)
    } finally {
      await client.destroy()
    }
  })
})

describe.each([['resume'], ['rewind']] as const)('every %s', (action) => {
  const finished = action === 'resume' ? 'CANCELLED' : 'SUCCESS'

  it('is refused for a viewer by the server, changes nothing and is audited as refused', async () => {
    const id = `${action}-viewer`
    await seed(live, [{ id, status: finished }])
    const reply = await unchecked(viewer, action, { id, expectedCount: 1 })
    expect(reply.status).toBe(403)
    expect((await rowOf(live, id))?.status).toBe(finished)
    const entries = await auditFor(id)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ actor: 'vera', action, outcome: 'refused' })
    expect(entries[0]?.message).toMatch(/operator role/)
  })

  it('tells a viewer how many workflows it would affect, because reading the scope changes nothing', async () => {
    const id = `${action}-scope`
    await seed(live, [{ id, status: finished }])
    const reply = await call(viewer, 'GET', `/api/workflow-actions/${action}?id=${id}`)
    expect(reply.status).toBe(200)
    expect(reply.json).toMatchObject({ workflowId: id, affected: 1, status: finished })
    expect((await rowOf(live, id))?.status).toBe(finished)
    expect(await auditFor(id)).toEqual([])
  })

  it('refuses a confirmation for another set than the one it names, audited', async () => {
    const id = `${action}-stale`
    await seed(idle, [{ id, status: finished }])
    const reply = await unchecked(operatorOnIdle, action, { id, expectedCount: 2 })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('count_changed')
    expect((await rowOf(idle, id))?.status).toBe(finished)
    expect((await auditFor(id)).map((e) => e.outcome)).toEqual(['refused'])
  })

  it('refuses a workflow that does not exist and a malformed request, both audited', async () => {
    const missing = await unchecked(operatorOnIdle, action, { id: 'wf-ghost', expectedCount: 1 })
    expect(missing.status).toBe(404)
    expect(missing.json.error).toBe('not_found')
    const before = (await allAudit()).length
    for (const body of [
      { id: '' },
      { id: 'x', expectedCount: 0 },
      { id: 'x', expectedCount: 1, scope: '' },
    ]) {
      const reply = await unchecked(operatorOnIdle, action, body)
      expect(reply.status).toBe(400)
    }
    expect((await allAudit()).length).toBe(before + 3)
  })

  it('shows the person the error when the database rejects the write, and still audits it', async () => {
    const id = `${action}-rejected`
    await seed(rejecting, [{ id, status: finished }])
    const reply = await confirmed(operatorOnRejecting, action, id)
    expect(reply.status, reply.text).toBe(502)
    expect(reply.json.error).toBe('action_failed')
    expect(String(reply.json.message)).toMatch(/not allowed to change the DBOS database/)
    expect((await rowOf(rejecting, id))?.status).toBe(finished)
    expect(await stepsOf(rejecting, id)).toEqual([0, 1, 2])
    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'failed'])
    expect(entries[1]).toMatchObject({ actor: 'orla', action, connection_name: 'rejecting' })
    expect(entries[1]?.message).toBe(reply.json.message)
  })
})

describe('on a schema 125 database', () => {
  const reason = 'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.'

  it.each([['resume'], ['rewind']] as const)(
    'refuses %s with the reason, changes nothing and audits it',
    async (action) => {
      const id = `old-${action}`
      await old.admin(async (c) => {
        await c.query(
          `INSERT INTO dbos.workflow_status (workflow_uuid, status, name, created_at, updated_at)
         VALUES ($1, 'CANCELLED', 'x', $2, $2)`,
          [id, created],
        )
      })
      const scope = await call(operatorOnOld, 'GET', `/api/workflow-actions/${action}?id=${id}`)
      expect(scope.status).toBe(409)
      expect(scope.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
      const reply = await unchecked(operatorOnOld, action, { id, expectedCount: 1 })
      expect(reply.status).toBe(409)
      expect(reply.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
      expect((await rowOf(old, id))?.status).toBe('CANCELLED')
      const entries = await auditFor(id)
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ action, outcome: 'refused', message: reason })
    },
  )

  it('has the reason because both client calls write suspend_key, a column from schema 126', async () => {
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
      await seed(database, [{ id: 'sdk-no-suspend-key', status: 'CANCELLED' }])
      const client = await DBOSClient.create({ systemDatabaseUrl: alone.url })
      try {
        await expect(client.resumeWorkflow('sdk-no-suspend-key')).rejects.toMatchObject({
          code: '42703',
        })
        await expect(client.rewindWorkflow('sdk-no-suspend-key')).rejects.toMatchObject({
          code: '42703',
        })
      } finally {
        await client.destroy()
      }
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

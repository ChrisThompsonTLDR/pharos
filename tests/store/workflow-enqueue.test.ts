import { randomUUID } from 'node:crypto'
import { DBOS } from '@dbos-inc/dbos-sdk'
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
const queueName = 'enqueue-queue'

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
let rejecting: DbosDatabase
let old: DbosDatabase
let viewer: Signed
let operator: Signed
let operatorOnRejecting: Signed
let operatorOnOld: Signed
const userIds = new Map<string, string>()

const echo = DBOS.registerWorkflow(async (n: number) => n * 2, { name: 'enqueue_echo' })
const waits = DBOS.registerWorkflow(
  async (topic: string) => `got ${await DBOS.recv<string>(topic, 60)}`,
  {
    name: 'enqueue_waits',
  },
)
const received = DBOS.registerWorkflow(async (...args: unknown[]) => JSON.stringify(args), {
  name: 'enqueue_received',
})
const waitsDefault = DBOS.registerWorkflow(
  async () => `got ${await DBOS.recv<string>(undefined, 60)}`,
  { name: 'enqueue_waits_default' },
)
void echo
void waits
void received
void waitsDefault

function expectActor(entries: readonly Audit[], username: string) {
  const id = userIds.get(username)
  expect(id, `no id for ${username}`).toBeDefined()
  expect(entries.length).toBeGreaterThan(0)
  for (const entry of entries) {
    expect(entry.actor_id, `${entry.outcome} entry`).toBe(id)
  }
}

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

const auditOf = (action: string, actor: string) =>
  inStore(
    async (c) =>
      (
        await c.query<Audit>(`${auditSql} WHERE action = $1 AND actor = $2 ORDER BY id`, [
          action,
          actor,
        ])
      ).rows,
  )

type Row = {
  status: string
  queue_name: string | null
  application_version: string | null
  application_name: string | null
  serialization: string | null
  name: string
  inputs: string | null
  output: string | null
}

async function rowOf(into: DbosDatabase, id: string): Promise<Row | undefined> {
  return into.admin(async (c) => {
    const result = await c.query<Row>(
      `SELECT ws.status, ws.queue_name, ws.application_version, ws.application_name,
              ws.serialization, ws.name, wi.inputs, wo.output
         FROM dbos.workflow_status ws
         LEFT JOIN dbos.workflow_input wi ON wi.workflow_uuid = ws.workflow_uuid
         LEFT JOIN dbos.workflow_output wo ON wo.workflow_uuid = ws.workflow_uuid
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

type Notification = {
  topic: string
  message: string
  serialization: string | null
  consumed: boolean
}

async function notificationsFor(id: string): Promise<Notification[]> {
  return live.admin(
    async (c) =>
      (
        await c.query<Notification>(
          'SELECT topic, message, serialization, consumed FROM dbos.notifications WHERE destination_uuid = $1',
          [id],
        )
      ).rows,
  )
}

function resultOf(row: Row | undefined): unknown {
  const parsed = JSON.parse(row?.output ?? 'null')
  return typeof parsed === 'object' && parsed !== null && 'json' in parsed ? parsed.json : parsed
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

const enqueueBody = (extra: Record<string, unknown> = {}) => ({
  requestId: randomUUID(),
  workflowName: 'enqueue_echo',
  queueName,
  arguments: '[21]',
  expectedCount: 1,
  ...extra,
})

const connectionOf = async (who: Signed) => {
  const listed = await call(who, 'GET', '/api/connections')
  return { connectionId: String(listed.json.activeId ?? '1') }
}

const enqueue = async (who: Signed, extra: Record<string, unknown> = {}) =>
  call(who, 'POST', '/api/workflow-actions/enqueue', {
    ...(await connectionOf(who)),
    ...enqueueBody(extra),
  })

const sendTo = async (who: Signed, extra: Record<string, unknown> = {}) =>
  call(who, 'POST', '/api/workflow-actions/send', {
    ...(await connectionOf(who)),
    requestId: randomUUID(),
    destinationId: 'nobody',
    topic: 'go',
    message: '"proceed"',
    expectedCount: 1,
    ...extra,
  })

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
  old = await createDbosDatabase(125, { workflowTables: true })
  DBOS.setConfig({
    name: 'enqueue-app',
    systemDatabaseUrl: live.adminDatabaseUrl,
    applicationVersion: 'v1',
  })
  await DBOS.launch()
  await DBOS.registerQueue(queueName, { concurrency: 4 })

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
  operatorOnRejecting = await signIn('orla', operatorPassword)
  operatorOnOld = await signIn('olga', operatorPassword)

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
  await connect('live', live, [viewer, operator])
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
  await rejecting?.drop()
  await old?.drop()
})

describe('enqueueing a workflow by name', () => {
  it('writes portable JSON, never the default format, and the application runs it to completion', async () => {
    const reply = await enqueue(operator)
    expect(reply.status, reply.text).toBe(200)
    const id = String(reply.json.newWorkflowId)
    expect(reply.json).toMatchObject({
      outcome: 'succeeded',
      action: 'enqueue',
      workflowName: 'enqueue_echo',
      queueName,
      applicationVersion: null,
      affected: 1,
    })
    const stored = await rowOf(live, id)
    expect(stored).toMatchObject({
      name: 'enqueue_echo',
      queue_name: queueName,
      serialization: 'portable_json',
    })
    expect(JSON.parse(stored?.inputs ?? 'null')).toEqual({ positionalArgs: [21] })
    await until(
      async () => (await rowOf(live, id))?.status,
      (status) => status === 'SUCCESS',
      'the enqueued workflow finishing',
    )
    expect(await rowOf(live, id)).toMatchObject({
      serialization: 'portable_json',
      application_version: 'v1',
    })
  })

  it('records an attempted entry and a succeeded entry for the signed-in person, without the arguments', async () => {
    const reply = await enqueue(operator, { arguments: '[22]' })
    const id = String(reply.json.newWorkflowId)
    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
    expectActor(entries, 'oscar')
    expect(entries[1]).toMatchObject({
      actor: 'oscar',
      actor_role: 'operator',
      action: 'enqueue',
      connection_name: 'live',
      target_ids: [id],
      parameters: {
        workflowName: 'enqueue_echo',
        queueName,
        serialization: 'portable_json',
        argumentsKind: 'positional',
        argumentCount: 1,
        argumentChars: 4,
        expectedCount: 1,
        newWorkflowId: id,
        affected: 1,
      },
      message: null,
    })
    expect(JSON.stringify(entries)).not.toContain('[22]')
  })

  it('writes named arguments as a JSON object next to empty positional ones, and a TypeScript workflow runs with none', async () => {
    const reply = await enqueue(operator, {
      workflowName: 'enqueue_received',
      arguments: '{"n": 3}',
    })
    expect(reply.status, reply.text).toBe(200)
    const id = String(reply.json.newWorkflowId)
    const stored = await rowOf(live, id)
    expect(stored?.serialization).toBe('portable_json')
    expect(JSON.parse(stored?.inputs ?? 'null')).toEqual({
      positionalArgs: [],
      namedArgs: { n: 3 },
    })
    await until(
      async () => (await rowOf(live, id))?.status,
      (status) => status === 'SUCCESS',
      'the named-arguments workflow finishing',
    )
    expect(resultOf(await rowOf(live, id))).toBe('[]')
  })

  it('delivers one object to a TypeScript workflow when it is wrapped in an array', async () => {
    const reply = await enqueue(operator, {
      workflowName: 'enqueue_received',
      arguments: '[{"n": 3}]',
    })
    expect(reply.status, reply.text).toBe(200)
    const id = String(reply.json.newWorkflowId)
    await until(
      async () => (await rowOf(live, id))?.status,
      (status) => status === 'SUCCESS',
      'the wrapped-object workflow finishing',
    )
    expect(resultOf(await rowOf(live, id))).toBe('[{"n":3}]')
  })

  it('creates one workflow when the same request is sent twice, as after an unknown outcome', async () => {
    const requestId = randomUUID()
    const before = Number(await countWorkflows(live))
    const first = await enqueue(operator, { requestId })
    const second = await enqueue(operator, { requestId })
    expect(first.status, first.text).toBe(200)
    expect(second.status, second.text).toBe(200)
    expect(second.json.newWorkflowId).toBe(first.json.newWorkflowId)
    expect(first.json.newWorkflowId).toBe(requestId)
    expect(Number(await countWorkflows(live))).toBe(before + 1)
    const entries = await auditFor(requestId)
    expect(entries.map((e) => e.outcome)).toEqual([
      'attempted',
      'succeeded',
      'attempted',
      'succeeded',
    ])
    expect(entries[1]?.parameters).toMatchObject({ requestId, newWorkflowId: requestId })
  })

  it('refuses a request id that is not a UUID and a name of only spaces, audited, creating nothing', async () => {
    const before = await countWorkflows(live)
    const badId = await enqueue(operator, { requestId: 'again' })
    expect(badId.status).toBe(400)
    expect(String(badId.json.message)).toContain('requestId')
    const spaces = await enqueue(operator, { workflowName: '   ' })
    expect(spaces.status).toBe(400)
    expect(String(spaces.json.message)).toContain('workflowName')
    expect(await countWorkflows(live)).toBe(before)
  })

  it('accepts a workflow name no application registered, which is then claimed and never runs', async () => {
    const reply = await enqueue(operator, { workflowName: 'nobody_registered_this' })
    expect(reply.status, reply.text).toBe(200)
    const id = String(reply.json.newWorkflowId)
    await until(
      async () => (await rowOf(live, id))?.status,
      (status) => status === 'PENDING',
      'the executor claiming the unknown workflow',
    )
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    expect((await rowOf(live, id))?.status).toBe('PENDING')
  })

  it('puts the workflow on the application version the person typed', async () => {
    const reply = await enqueue(operator, {
      applicationVersion: 'nobody-runs-this',
      arguments: '[1]',
    })
    expect(reply.status, reply.text).toBe(200)
    const id = String(reply.json.newWorkflowId)
    expect(reply.json.applicationVersion).toBe('nobody-runs-this')
    expect(await rowOf(live, id)).toMatchObject({
      status: 'ENQUEUED',
      application_version: 'nobody-runs-this',
    })
    const entries = await auditFor(id)
    expect(entries[1]?.parameters).toMatchObject({ applicationVersion: 'nobody-runs-this' })
  })

  it.each([
    ['not JSON', '[1, 2', /^The arguments are not valid JSON: /],
    ['a bare value', '7', /wrapped in \[ \]/],
    ['empty', '', /are empty/],
    ['too large a number', '[12345678901234567890]', /too large to keep exactly/],
  ])(
    'refuses arguments that are %s with a clear message, audited, creating nothing',
    async (_label, text, message) => {
      const before = await countWorkflows(live)
      const earlier = (await auditOf('enqueue', 'oscar')).length
      const reply = await enqueue(operator, { arguments: text })
      expect(reply.status).toBe(400)
      expect(reply.json.error).toBe('bad_request')
      expect(String(reply.json.message)).toMatch(message)
      expect(await countWorkflows(live)).toBe(before)
      const entries = (await auditOf('enqueue', 'oscar')).slice(earlier)
      expect(entries.map((e) => e.outcome)).toEqual(['refused'])
      expectActor(entries, 'oscar')
    },
  )

  it('refuses a confirmation for another number of workflows, creating nothing', async () => {
    const before = await countWorkflows(live)
    const reply = await enqueue(operator, { expectedCount: 2 })
    expect(reply.status).toBe(409)
    expect(reply.json).toMatchObject({ error: 'count_changed' })
    expect(await countWorkflows(live)).toBe(before)
  })

  it('refuses a viewer, audited, creating nothing', async () => {
    const before = await countWorkflows(live)
    const reply = await enqueue(viewer)
    expect(reply.status).toBe(403)
    expect(await countWorkflows(live)).toBe(before)
    const entries = await auditOf('enqueue', 'vera')
    expect(entries.map((e) => e.outcome)).toEqual(['refused'])
    expectActor(entries, 'vera')
  })

  it('is refused on schema 125, where the other actions are, audited, creating nothing', async () => {
    const before = await countWorkflows(old)
    const reply = await enqueue(operatorOnOld)
    expect(reply.status).toBe(409)
    expect(reply.json).toMatchObject({
      error: 'actions_unsupported_schema',
      message: 'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.',
    })
    expect(await countWorkflows(old)).toBe(before)
    const entries = await auditOf('enqueue', 'olga')
    expect(entries.map((e) => e.outcome)).toEqual(['refused'])
    expectActor(entries, 'olga')
  })

  it('tells the person when the database rejects the write, creates nothing and audits the failure', async () => {
    const before = await countWorkflows(rejecting)
    const reply = await enqueue(operatorOnRejecting)
    expect(reply.status).toBe(502)
    expect(reply.json.error).toBe('action_failed')
    expect(String(reply.json.message)).toContain('not allowed to change the DBOS database')
    expect(await countWorkflows(rejecting)).toBe(before)
    const entries = await auditOf('enqueue', 'orla')
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'failed'])
    expectActor(entries, 'orla')
  })

  it('lists the registered queues for the form, and refuses on schema 125', async () => {
    const seen = await call(viewer, 'GET', '/api/workflow-actions/enqueue')
    expect(seen.status, seen.text).toBe(200)
    expect(seen.json.schemaVersion).toBe(supportedSchemaVersions.max)
    expect(seen.json.queues).toContain(queueName)
    const refused = await call(operatorOnOld, 'GET', '/api/workflow-actions/enqueue')
    expect(refused.status).toBe(409)
    expect(refused.json.error).toBe('actions_unsupported_schema')
  })
})

describe('sending a message', () => {
  it('delivers portable JSON to a workflow that waits for the topic, which then continues', async () => {
    const enqueued = await enqueue(operator, {
      workflowName: 'enqueue_waits',
      arguments: '["approval"]',
    })
    expect(enqueued.status, enqueued.text).toBe(200)
    const id = String(enqueued.json.newWorkflowId)
    await until(
      async () => (await rowOf(live, id))?.status,
      (status) => status === 'PENDING',
      'the workflow starting to wait',
    )
    const reply = await sendTo(operator, {
      destinationId: id,
      topic: 'approval',
      message: '"proceed"',
    })
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json).toMatchObject({
      outcome: 'succeeded',
      action: 'send',
      destinationId: id,
      topic: 'approval',
      affected: 1,
    })
    await until(
      async () => (await rowOf(live, id))?.status,
      (status) => status === 'SUCCESS',
      'the waiting workflow receiving the message',
    )
    expect(JSON.stringify((await rowOf(live, id))?.output)).toContain('got proceed')
    expect(await notificationsFor(id)).toEqual([
      { topic: 'approval', message: '"proceed"', serialization: 'portable_json', consumed: true },
    ])
    const entries = await auditFor(id)
    expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual([
      'enqueue:attempted',
      'enqueue:succeeded',
      'send:attempted',
      'send:succeeded',
    ])
    expect(entries[3]).toMatchObject({
      actor: 'oscar',
      connection_name: 'live',
      target_ids: [id],
      parameters: { topic: 'approval', serialization: 'portable_json', messageChars: 9 },
    })
    expectActor(entries, 'oscar')
  })

  it('delivers a message with no topic to a workflow that waits on the default topic', async () => {
    const enqueued = await enqueue(operator, {
      workflowName: 'enqueue_waits_default',
      arguments: '[]',
    })
    const id = String(enqueued.json.newWorkflowId)
    await until(
      async () => (await rowOf(live, id))?.status,
      (status) => status === 'PENDING',
      'the workflow starting to wait',
    )
    const reply = await sendTo(operator, { destinationId: id, topic: undefined })
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json.topic).toBeNull()
    await until(
      async () => (await rowOf(live, id))?.status,
      (status) => status === 'SUCCESS',
      'the workflow receiving the default-topic message',
    )
    expect(resultOf(await rowOf(live, id))).toBe('got proceed')
    expect(await notificationsFor(id)).toEqual([
      {
        topic: '__null__topic__',
        message: '"proceed"',
        serialization: 'portable_json',
        consumed: true,
      },
    ])
  })

  it('delivers one message when the same send is repeated, as after an unknown outcome', async () => {
    const enqueued = await enqueue(operator, {
      workflowName: 'enqueue_waits',
      arguments: '["never-read"]',
    })
    const id = String(enqueued.json.newWorkflowId)
    const requestId = randomUUID()
    const body = { destinationId: id, topic: 'dup', message: '"once"', requestId }
    expect((await sendTo(operator, body)).status).toBe(200)
    expect((await sendTo(operator, body)).status).toBe(200)
    const rows = (await notificationsFor(id)).filter((row) => row.topic === 'dup')
    expect(rows).toHaveLength(1)
    const sent = (await auditFor(id)).filter((e) => e.action === 'send')
    expect(sent.map((e) => e.outcome)).toEqual(['attempted', 'succeeded', 'attempted', 'succeeded'])
    expect(sent[1]?.parameters).toMatchObject({ requestId })
  })

  it('shows the error of the client when the destination does not exist, and audits the failure', async () => {
    const reply = await sendTo(operator, { destinationId: 'no-such-workflow' })
    expect(reply.status).toBe(502)
    expect(reply.json.error).toBe('action_failed')
    expect(String(reply.json.message)).toContain('non-existent destination workflow')
    expect(String(reply.json.message)).toContain('no-such-workflow')
    expect(await notificationsFor('no-such-workflow')).toEqual([])
    const entries = await auditFor('no-such-workflow')
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'failed'])
    expectActor(entries, 'oscar')
  })

  it('refuses a message that is not JSON with a clear message, audited', async () => {
    const reply = await sendTo(operator, { destinationId: 'wf-bad-json', message: 'proceed' })
    expect(reply.status).toBe(400)
    expect(String(reply.json.message)).toMatch(/^The message is not valid JSON: /)
    const entries = await auditFor('wf-bad-json')
    expect(entries.map((e) => e.outcome)).toEqual(['refused'])
    expectActor(entries, 'oscar')
  })

  it('refuses a viewer, audited, and is refused on schema 125', async () => {
    const forViewer = await sendTo(viewer, { destinationId: 'wf-viewer' })
    expect(forViewer.status).toBe(403)
    const viewerEntries = await auditFor('wf-viewer')
    expect(viewerEntries.map((e) => e.outcome)).toEqual(['refused'])
    expectActor(viewerEntries, 'vera')
    const onOld = await sendTo(operatorOnOld, { destinationId: 'wf-old' })
    expect(onOld.status).toBe(409)
    expect(onOld.json.error).toBe('actions_unsupported_schema')
    expect((await auditFor('wf-old')).map((e) => e.outcome)).toEqual(['refused'])
  })
})

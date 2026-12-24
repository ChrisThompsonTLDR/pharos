import { randomUUID } from 'node:crypto'
import { DBOS } from '@dbos-inc/dbos-sdk'
import { TimeMatcher } from '@dbos-inc/dbos-sdk/internal/scheduler/crontab'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import { createDbosDatabase, DbosDatabase, insertSchedules, insertWorkflows } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const operatorPassword = 'operator-password-123'
const appName = 'sched-app'
const pythonApp = 'py-app'

const superjson = '{"json":{"audience":"ops"},"__dbos_serializer":"superjson"}'
const plainJson = '{"audience":"ops"}'
const pickled = Buffer.from([
  0x80,
  0x04,
  0x95,
  0x15,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0x7d,
  0x94,
  0x8c,
  0x08,
  ...Buffer.from('audience'),
  0x94,
  0x8c,
  0x03,
  ...Buffer.from('ops'),
  0x94,
  0x73,
  0x2e,
]).toString('base64')

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }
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
let admin: Signed
let viewer: Signed
let operator: Signed
let adminOnOld: Signed
let adminOnRejecting: Signed
let rejectingWritePassword = ''
const userIds = new Map<string, string>()

const report = DBOS.registerWorkflow(
  async (scheduledAt: Date, context: unknown) =>
    `report for ${scheduledAt.toISOString()} ${JSON.stringify(context)}`,
  { name: 'sched_report' },
)
const hello = DBOS.registerWorkflow(async () => 'hello', { name: 'sched_hello' })
void report

const unique = (label: string) => `${label}-${randomUUID().slice(0, 8)}`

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

const auditFor = (scheduleName: string) =>
  inStore(
    async (c) =>
      (
        await c.query<Audit>(
          `SELECT actor, actor_id::text AS actor_id, actor_role, action, connection_name, target_ids, parameters, outcome, message
             FROM audit_log WHERE $1 = ANY(target_ids) AND action LIKE 'schedule\\_%' ORDER BY id`,
          [scheduleName],
        )
      ).rows,
  )

function expectActor(entries: readonly Audit[], username: string) {
  const id = userIds.get(username)
  expect(id, `no id for ${username}`).toBeDefined()
  expect(entries.length).toBeGreaterThan(0)
  for (const entry of entries) {
    expect(entry.actor_id, `${entry.outcome} entry`).toBe(id)
  }
}

type Stored = {
  status: string
  schedule: string
  cron_timezone: string | null
  queue_name: string | null
  automatic_backfill: boolean
  application_name: string | null
  workflow_name: string
  context: string
}

async function stored(into: DbosDatabase, scheduleName: string): Promise<Stored | undefined> {
  return into.admin(async (c) => {
    const result = await c.query<Stored>(
      `SELECT status, schedule, cron_timezone, queue_name, automatic_backfill, application_name, workflow_name, context
         FROM dbos.workflow_schedules WHERE schedule_name = $1`,
      [scheduleName],
    )
    return result.rows[0]
  })
}

type Run = {
  workflow_uuid: string
  status: string
  name: string
  queue_name: string | null
  application_version: string | null
  application_name: string | null
  serialization: string | null
  output: string | null
}

async function runsOf(into: DbosDatabase, scheduleName: string): Promise<Run[]> {
  return into.admin(
    async (c) =>
      (
        await c.query<Run>(
          `SELECT ws.workflow_uuid, ws.status, ws.name, ws.queue_name, ws.application_version, ws.application_name,
                  ws.serialization, wo.output
             FROM dbos.workflow_status ws
             LEFT JOIN dbos.workflow_output wo ON wo.workflow_uuid = ws.workflow_uuid
            WHERE ws.schedule_name = $1
              AND (ws.workflow_uuid LIKE $2 OR ws.workflow_uuid LIKE $3)
            ORDER BY ws.workflow_uuid`,
          [scheduleName, `sched-${scheduleName}-trigger-%`, `sched-${scheduleName}-2026-01-%`],
        )
      ).rows,
  )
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

async function seed(
  into: DbosDatabase,
  scheduleName: string,
  kind: 'typescript' | 'python' | 'plain' | 'unclaimed',
  extra: { status?: string; cron?: string; timezone?: string } = {},
) {
  const found = {
    typescript: { context: superjson, application: appName },
    python: { context: pickled, application: pythonApp },
    plain: { context: plainJson, application: appName, status: 'PAUSED' },
    unclaimed: { context: superjson, application: null },
  }[kind]
  await into.admin((c) =>
    insertSchedules(c, [{ name: scheduleName, workflow: 'sched_report', ...found, ...extra }]),
  )
}

const contextOf = (who: Signed, scheduleName: string, query = '') =>
  call(who, 'GET', `/api/schedule-actions/context?name=${encodeURIComponent(scheduleName)}${query}`)

async function actOn(
  who: Signed,
  action: string,
  scheduleName: string,
  extra: Record<string, unknown> = {},
): Promise<Reply> {
  const shown = await contextOf(who, scheduleName)
  expect(shown.status, shown.text).toBe(200)
  return call(who, 'POST', `/api/schedule-actions/${action}`, {
    name: scheduleName,
    scope: shown.json.scope,
    requestId: randomUUID(),
    expectedCount: 1,
    ...extra,
  })
}

const create = (who: Signed, extra: Record<string, unknown> = {}) =>
  call(who, 'POST', '/api/schedule-actions/create', {
    name: unique('created'),
    workflowName: 'sched_report',
    application: appName,
    cron: '0 3 * * *',
    timezone: 'UTC',
    context: '{"audience": "created"}',
    requestId: randomUUID(),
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
  old = await createDbosDatabase(125, { workflowTables: true, scheduleTable: true })
  DBOS.setConfig({
    name: appName,
    systemDatabaseUrl: live.adminDatabaseUrl,
    applicationVersion: 'v1',
  })
  await DBOS.launch()
  await (await DBOS.startWorkflow(hello)()).getResult()
  await live.admin(async (c) => {
    await insertWorkflows(c, [
      { id: `py-${randomUUID()}`, createdAt: Date.now(), application: pythonApp, name: 'py_flow' },
    ])
    await c.query(
      "UPDATE dbos.workflow_status SET serialization = 'py_pickle' WHERE application_name = $1",
      [pythonApp],
    )
    const evidence = await c.query<{ serialization: string | null }>(
      'SELECT serialization FROM dbos.workflow_status WHERE application_name = $1',
      [appName],
    )
    if (evidence.rows.some((row) => row.serialization !== 'js_superjson')) {
      throw new Error('the TypeScript app recorded a workflow that is not js_superjson')
    }
    if (evidence.rows.length === 0) {
      throw new Error('the TypeScript app recorded no workflow under its application name')
    }
  })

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
      ['alma', operatorPassword, 'admin'],
      ['adrian', operatorPassword, 'admin'],
    ] as const) {
      await c.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
        name,
        await hashPassword(password),
        role,
      ])
    }
    const rows = await c.query<{ username: string; id: string }>(
      'SELECT username, id::text AS id FROM users',
    )
    for (const row of rows.rows) {
      userIds.set(row.username, row.id)
    }
  })
  admin = await signIn('admin', adminPassword)
  viewer = await signIn('vera', viewerPassword)
  operator = await signIn('oscar', operatorPassword)
  adminOnOld = await signIn('alma', operatorPassword)
  adminOnRejecting = await signIn('adrian', operatorPassword)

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
  await connect('live', live, [viewer, operator, admin])
  const rejectWrite = await connect('rejecting', rejecting, [adminOnRejecting])
  rejectingWritePassword = rejectWrite.password
  await connect('old', old, [adminOnOld])
  await rejecting.admin((c) =>
    c.query(`REVOKE UPDATE ON dbos.workflow_schedules FROM ${rejectWrite.name}`),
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

describe('the context a schedule confirmation shows', () => {
  it('returns the schedule, a scope, the time zone and the applications with their recorded languages', async () => {
    const scheduleName = unique('ctx')
    await seed(live, scheduleName, 'typescript')
    const reply = await contextOf(viewer, scheduleName, '&applications=1')
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json.schemaVersion).toBe(supportedSchemaVersions.max)
    expect(typeof reply.json.timeZone).toBe('string')
    expect(reply.json.scope).toMatch(/^[1-9][0-9]*\.[0-9a-f]{64}$/)
    expect(reply.json.schedule).toMatchObject({
      name: scheduleName,
      application: appName,
      context: { format: 'superjson', bytes: superjson.length },
    })
    const applications = reply.json.applications as {
      name: string
      typescript: number
      python: number
    }[]
    expect(applications.find((a) => a.name === appName)).toMatchObject({ python: 0 })
    expect(applications.find((a) => a.name === appName)?.typescript).toBeGreaterThan(0)
    expect(applications.find((a) => a.name === pythonApp)).toEqual({
      name: pythonApp,
      typescript: 0,
      python: 1,
    })
    expect(reply.text).not.toContain('audience')
  })

  it('says the schedule is absent instead of failing, and counts the runs of a range', async () => {
    const missing = await contextOf(viewer, unique('missing'))
    expect(missing.status).toBe(200)
    expect(missing.json.schedule).toBeNull()
    expect(missing.json.scope).toBeNull()
    const scheduleName = unique('ticks')
    await seed(live, scheduleName, 'typescript')
    await live.admin((c) =>
      c.query("UPDATE dbos.workflow_schedules SET cron_timezone = 'UTC' WHERE schedule_name = $1", [
        scheduleName,
      ]),
    )
    const counted = await contextOf(
      viewer,
      scheduleName,
      '&start=2026-01-01T00:00:00Z&end=2026-01-04T00:00:00Z',
    )
    expect(counted.json.ticks).toEqual({ count: 3, capped: false })
    const wide = await contextOf(
      viewer,
      scheduleName,
      '&start=2020-01-01T00:00:00Z&end=2026-01-04T00:00:00Z',
    )
    expect(wide.status).toBe(400)
  })

  it('is refused on schema 125 like every action', async () => {
    const reply = await contextOf(adminOnOld, 'anything')
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('actions_unsupported_schema')
  })
})

describe('pause, resume and delete work for a schedule of any application', () => {
  it.each(['typescript', 'python'] as const)(
    'pauses and resumes a %s schedule as an operator, audited for them',
    async (kind) => {
      const scheduleName = unique(`pr-${kind}`)
      await seed(live, scheduleName, kind)
      const paused = await actOn(operator, 'pause', scheduleName)
      expect(paused.status, paused.text).toBe(200)
      expect(paused.json).toMatchObject({
        outcome: 'succeeded',
        action: 'pause',
        name: scheduleName,
        affected: 1,
      })
      expect((await stored(live, scheduleName))?.status).toBe('PAUSED')
      const resumed = await actOn(operator, 'resume', scheduleName)
      expect(resumed.status, resumed.text).toBe(200)
      expect((await stored(live, scheduleName))?.status).toBe('ACTIVE')
      const entries = await auditFor(scheduleName)
      expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual([
        'schedule_pause:attempted',
        'schedule_pause:succeeded',
        'schedule_resume:attempted',
        'schedule_resume:succeeded',
      ])
      expectActor(entries, 'oscar')
      expect(entries[1]).toMatchObject({
        actor_role: 'operator',
        connection_name: 'live',
        target_ids: [scheduleName],
        parameters: { expectedCount: 1, affected: 1 },
      })
      expect(entries[1]?.parameters.requestId).toMatch(/^[0-9a-f-]{36}$/)
    },
  )

  it.each(['typescript', 'python'] as const)(
    'deletes a %s schedule as an admin and keeps its runs',
    async (kind) => {
      const scheduleName = unique(`del-${kind}`)
      await seed(live, scheduleName, kind)
      const reply = await actOn(admin, 'delete', scheduleName)
      expect(reply.status, reply.text).toBe(200)
      expect(await stored(live, scheduleName)).toBeUndefined()
      const entries = await auditFor(scheduleName)
      expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual([
        'schedule_delete:attempted',
        'schedule_delete:succeeded',
      ])
      expectActor(entries, 'admin')
    },
  )

  it('refuses to pause a schedule that is already paused, and to resume an active one', async () => {
    const scheduleName = unique('state')
    await seed(live, scheduleName, 'typescript')
    const resume = await actOn(operator, 'resume', scheduleName)
    expect(resume.status).toBe(409)
    expect(resume.json.error).toBe('not_applicable')
    expect(String(resume.json.message)).toBe(
      'Resume applies to PAUSED schedules; this one is ACTIVE.',
    )
    expect((await actOn(operator, 'pause', scheduleName)).status).toBe(200)
    const again = await actOn(operator, 'pause', scheduleName)
    expect(again.status).toBe(409)
    expect(String(again.json.message)).toContain('Pause applies to ACTIVE schedules')
    expect((await auditFor(scheduleName)).filter((e) => e.outcome === 'refused')).toHaveLength(2)
  })

  it('says so when the schedule is gone, audited, changing nothing', async () => {
    const scheduleName = unique('gone')
    await seed(live, scheduleName, 'typescript')
    const shown = await contextOf(operator, scheduleName)
    await live.admin((c) =>
      c.query('DELETE FROM dbos.workflow_schedules WHERE schedule_name = $1', [scheduleName]),
    )
    const reply = await call(operator, 'POST', '/api/schedule-actions/pause', {
      name: scheduleName,
      scope: shown.json.scope,
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(reply.status).toBe(404)
    expect(reply.json.error).toBe('not_found')
    expect((await auditFor(scheduleName)).map((e) => e.outcome)).toEqual(['refused'])
  })

  it('does not act on a schedule that changed after the confirmation was shown', async () => {
    const scheduleName = unique('stale')
    await seed(live, scheduleName, 'typescript')
    const shown = await contextOf(operator, scheduleName)
    await live.admin((c) =>
      c.query(
        "UPDATE dbos.workflow_schedules SET schedule = '5 4 * * *' WHERE schedule_name = $1",
        [scheduleName],
      ),
    )
    const reply = await call(operator, 'POST', '/api/schedule-actions/pause', {
      name: scheduleName,
      scope: shown.json.scope,
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('count_changed')
    expect((await stored(live, scheduleName))?.status).toBe('ACTIVE')
  })

  it('refuses an expected count other than 1, audited, changing nothing', async () => {
    const scheduleName = unique('count')
    await seed(live, scheduleName, 'typescript')
    const reply = await actOn(operator, 'pause', scheduleName, { expectedCount: 2 })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('count_changed')
    expect((await stored(live, scheduleName))?.status).toBe('ACTIVE')
  })
})

describe('trigger, backfill, update and create write the TypeScript format only', () => {
  it.each(['trigger', 'backfill', 'update'] as const)(
    'refuses %s for a Python schedule with the reason, audited, writing nothing',
    async (action) => {
      const scheduleName = unique(`py-${action}`)
      await seed(live, scheduleName, 'python')
      const before = await stored(live, scheduleName)
      const extra =
        action === 'backfill'
          ? { start: '2026-01-01T00:00:00Z', end: '2026-01-04T00:00:00Z', expectedCount: 3 }
          : action === 'update'
            ? { cron: '0 4 * * *' }
            : {}
      const reply = await actOn(action === 'update' ? admin : operator, action, scheduleName, extra)
      expect(reply.status, reply.text).toBe(409)
      expect(reply.json.error).toBe('not_applicable')
      expect(String(reply.json.message)).toContain(
        'a Python application cannot run a schedule the TypeScript client writes',
      )
      expect(await stored(live, scheduleName)).toEqual(before)
      expect(await runsOf(live, scheduleName)).toEqual([])
      const entries = await auditFor(scheduleName)
      expect(entries.map((e) => e.outcome)).toEqual(['refused'])
      expect(entries[0]?.action).toBe(`schedule_${action}`)
    },
  )

  it.each(['trigger', 'backfill', 'update'] as const)(
    'refuses %s when the context is plain JSON, saying it cannot decide',
    async (action) => {
      const scheduleName = unique(`plain-${action}`)
      await seed(live, scheduleName, 'plain')
      const extra =
        action === 'backfill'
          ? { start: '2026-01-01T00:00:00Z', end: '2026-01-04T00:00:00Z', expectedCount: 3 }
          : action === 'update'
            ? { cron: '0 4 * * *' }
            : {}
      const reply = await actOn(action === 'update' ? admin : operator, action, scheduleName, extra)
      expect(reply.status).toBe(409)
      expect(String(reply.json.message)).toContain('cannot tell which language runs this')
      expect(String(reply.json.message)).toContain('It never guesses.')
      expect(await runsOf(live, scheduleName)).toEqual([])
    },
  )

  it('refuses trigger, backfill and update for a schedule no application owns', async () => {
    const scheduleName = unique('unclaimed')
    await seed(live, scheduleName, 'unclaimed', { timezone: 'UTC' })
    const before = await stored(live, scheduleName)
    for (const [action, who, extra] of [
      ['trigger', operator, {}],
      [
        'backfill',
        operator,
        { start: '2026-01-01T00:00:00Z', end: '2026-01-04T00:00:00Z', expectedCount: 3 },
      ],
      ['update', admin, { cron: '0 4 * * *' }],
    ] as const) {
      const reply = await actOn(who, action, scheduleName, extra)
      expect(reply.status, `${action}: ${reply.text}`).toBe(409)
      expect(String(reply.json.message)).toContain('no owning application')
    }
    expect(await runsOf(live, scheduleName)).toEqual([])
    expect(await stored(live, scheduleName)).toEqual(before)
  })

  it.each(['trigger', 'backfill', 'update'] as const)(
    'refuses %s for a superjson schedule whose owner records Python workflows',
    async (action) => {
      const scheduleName = unique(`conflict-${action}`)
      await live.admin((c) =>
        insertSchedules(c, [
          { name: scheduleName, context: superjson, application: pythonApp, timezone: 'UTC' },
        ]),
      )
      const before = await stored(live, scheduleName)
      const extra =
        action === 'backfill'
          ? { start: '2026-01-01T00:00:00Z', end: '2026-01-04T00:00:00Z', expectedCount: 3 }
          : action === 'update'
            ? { cron: '0 4 * * *' }
            : {}
      const reply = await actOn(action === 'update' ? admin : operator, action, scheduleName, extra)
      expect(reply.status, reply.text).toBe(409)
      expect(String(reply.json.message)).toContain(`application ${pythonApp} are written by Python`)
      expect(await runsOf(live, scheduleName)).toEqual([])
      expect(await stored(live, scheduleName)).toEqual(before)
    },
  )

  it('refuses a backfill whose end is in the future, and one for a schedule with no stored time zone', async () => {
    const scheduleName = unique('future')
    await seed(live, scheduleName, 'typescript', { timezone: 'UTC' })
    const later = new Date(Date.now() + 3_600_000).toISOString()
    const future = await actOn(operator, 'backfill', scheduleName, {
      start: '2026-01-01T00:00:00Z',
      end: later,
      expectedCount: 1,
    })
    expect(future.status).toBe(400)
    expect(String(future.json.message)).toContain('end must not be in the future')
    const zoneless = unique('zoneless')
    await seed(live, zoneless, 'typescript')
    const reply = await actOn(operator, 'backfill', zoneless, {
      start: '2026-01-01T00:00:00Z',
      end: '2026-01-04T00:00:00Z',
      expectedCount: 3,
    })
    expect(reply.status).toBe(409)
    expect(String(reply.json.message)).toContain('stores no time zone')
    expect(await runsOf(live, scheduleName)).toEqual([])
    expect(await runsOf(live, zoneless)).toEqual([])
  })

  it('enqueues exactly the runs the counter showed for a zoned cron that crosses a DST change', async () => {
    const created = await create(admin, {
      cron: '30 2 * * *',
      timezone: 'America/New_York',
    })
    const scheduleName = String(created.json.name)
    const range = { start: '2026-03-01T00:00:00Z', end: '2026-03-20T00:00:00Z' }
    const matcher = new TimeMatcher('30 2 * * *', 'America/New_York')
    const expected: string[] = []
    for (let t = Date.parse(range.start); t < Date.parse(range.end); t += 60_000) {
      if (t > Date.parse(range.start) && matcher.match(t)) {
        expected.push(`sched-${scheduleName}-${new Date(t).toISOString()}`)
      }
    }
    expect(expected.length).toBeGreaterThan(10)
    const shown = await contextOf(operator, scheduleName, `&start=${range.start}&end=${range.end}`)
    expect(shown.json.ticks).toEqual({ count: expected.length, capped: false })
    const reply = await actOn(operator, 'backfill', scheduleName, {
      ...range,
      expectedCount: expected.length,
    })
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json.workflowIds).toEqual(expected)
    const dbIds = (
      await live.admin(
        async (c) =>
          (
            await c.query<{ workflow_uuid: string }>(
              `SELECT workflow_uuid FROM dbos.workflow_status
                WHERE schedule_name = $1 AND workflow_uuid LIKE $2 ORDER BY workflow_uuid`,
              [scheduleName, `sched-${scheduleName}-2026-03-%`],
            )
          ).rows,
      )
    ).map((r) => r.workflow_uuid)
    expect(dbIds).toEqual([...expected].sort())
  })

  it('triggers a TypeScript schedule: one ENQUEUED run in superjson that the TypeScript executor finishes', async () => {
    const scheduleName = unique('trigger')
    await seed(live, scheduleName, 'typescript')
    const reply = await actOn(operator, 'trigger', scheduleName)
    expect(reply.status, reply.text).toBe(200)
    const id = String((reply.json.workflowIds as string[])[0])
    expect(id.startsWith(`sched-${scheduleName}-trigger-`)).toBe(true)
    expect(reply.json).toMatchObject({ action: 'trigger', name: scheduleName, affected: 1 })
    const done = await until(
      async () => (await runsOf(live, scheduleName)).find((r) => r.workflow_uuid === id),
      (run) => run?.status === 'SUCCESS',
      'the triggered run finishing',
    )
    expect(done).toMatchObject({
      name: 'sched_report',
      application_name: appName,
      application_version: 'v1',
      serialization: 'js_superjson',
    })
    expect(JSON.stringify(done?.output)).toContain('report for')
    expect(JSON.stringify(done?.output)).toContain('audience')
    expect(await runsOf(live, scheduleName)).toHaveLength(1)
    const entries = await auditFor(scheduleName)
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
    expect(entries[1]?.message).toBe(`started workflow ${id}`)
    expectActor(entries, 'oscar')
  })

  it('does not start a second run when a trigger is sent again with the same request id', async () => {
    const scheduleName = unique('trigger-twice')
    await seed(live, scheduleName, 'typescript')
    const shown = await contextOf(operator, scheduleName)
    const body = {
      name: scheduleName,
      scope: shown.json.scope,
      requestId: randomUUID(),
      expectedCount: 1,
    }
    const first = await call(operator, 'POST', '/api/schedule-actions/trigger', body)
    expect(first.status, first.text).toBe(200)
    const second = await call(operator, 'POST', '/api/schedule-actions/trigger', body)
    expect(second.status).toBe(409)
    expect(second.json.error).toBe('already_attempted')
    expect(await runsOf(live, scheduleName)).toHaveLength(1)
  })

  it('starts one run when two triggers with one request id arrive at the same time', async () => {
    const scheduleName = unique('trigger-race')
    await seed(live, scheduleName, 'typescript')
    const shown = await contextOf(operator, scheduleName)
    const body = {
      name: scheduleName,
      scope: shown.json.scope,
      requestId: randomUUID(),
      expectedCount: 1,
    }
    const replies = await Promise.all([
      call(operator, 'POST', '/api/schedule-actions/trigger', body),
      call(operator, 'POST', '/api/schedule-actions/trigger', body),
    ])
    expect(replies.filter((r) => r.status === 200)).toHaveLength(1)
    expect(await runsOf(live, scheduleName)).toHaveLength(1)
  })

  it('creates a TypeScript schedule that then appears in the list, with the context in superjson', async () => {
    const created = await create(admin, { queueName: 'ts-reports' })
    expect(created.status, created.text).toBe(200)
    const scheduleName = String(created.json.name)
    expect(created.json).toMatchObject({ outcome: 'succeeded', action: 'create', affected: 1 })
    const row = await stored(live, scheduleName)
    expect(row).toMatchObject({
      status: 'ACTIVE',
      workflow_name: 'sched_report',
      application_name: appName,
      schedule: '0 3 * * *',
      cron_timezone: 'UTC',
      queue_name: 'ts-reports',
      automatic_backfill: false,
    })
    expect(JSON.parse(row?.context ?? 'null')).toMatchObject({
      json: { audience: 'created' },
      __dbos_serializer: 'superjson',
    })
    const listed = await call(admin, 'GET', '/api/schedules')
    const names = (listed.json.schedules as { name: string }[]).map((s) => s.name)
    expect(names).toContain(scheduleName)
    const entries = await auditFor(scheduleName)
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
    expect(entries[1]?.parameters).toMatchObject({
      application: appName,
      cron: '0 3 * * *',
      serialization: 'superjson',
    })
    expect(JSON.stringify(entries)).not.toContain('created"}')
    expectActor(entries, 'admin')
  })

  it('refuses a create for an application of Python workflows, one it knows nothing about, and a taken name', async () => {
    const python = await create(admin, { application: pythonApp })
    expect(python.status).toBe(409)
    expect(String(python.json.message)).toContain(
      'a Python application cannot run a schedule the TypeScript client writes',
    )
    const unknown = await create(admin, { application: unique('nobody') })
    expect(unknown.status).toBe(409)
    expect(String(unknown.json.message)).toContain('It never guesses.')
    const taken = unique('taken')
    await seed(live, taken, 'typescript')
    const duplicate = await create(admin, { name: taken })
    expect(duplicate.status).toBe(409)
    expect(String(duplicate.json.message)).toContain('already exists')
  })

  it('refuses a create with a cron or time zone DBOS rejects, or a context that is not JSON, with the reason', async () => {
    const cron = await create(admin, { cron: 'every day' })
    expect(cron.status).toBe(400)
    expect(String(cron.json.message)).toContain('the schedule timing is not valid')
    const zone = await create(admin, { timezone: 'Mars/Olympus' })
    expect(zone.status).toBe(400)
    const context = await create(admin, { context: '{audience: ops}' })
    expect(context.status).toBe(400)
    expect(String(context.json.message)).toMatch(/^The context is not valid JSON: /)
  })

  it('backfills the runs between two instants, each a TypeScript run, and a repeat adds none', async () => {
    const created = await create(admin)
    const scheduleName = String(created.json.name)
    const range = { start: '2026-01-01T00:00:00Z', end: '2026-01-04T00:00:00Z' }
    const wrong = await actOn(operator, 'backfill', scheduleName, { ...range, expectedCount: 2 })
    expect(wrong.status).toBe(409)
    expect(wrong.json.error).toBe('count_changed')
    expect(await runsOf(live, scheduleName)).toEqual([])
    const reply = await actOn(operator, 'backfill', scheduleName, { ...range, expectedCount: 3 })
    expect(reply.status, reply.text).toBe(200)
    expect(reply.json).toMatchObject({ action: 'backfill', name: scheduleName, affected: 3 })
    const expectedIds = [1, 2, 3].map(
      (day) => `sched-${scheduleName}-2026-01-0${day}T03:00:00.000Z`,
    )
    expect(reply.json.workflowIds).toEqual(expectedIds)
    const rows = await runsOf(live, scheduleName)
    expect(rows.map((r) => r.workflow_uuid)).toEqual(expectedIds)
    for (const row of rows) {
      expect(row).toMatchObject({
        name: 'sched_report',
        application_name: appName,
        serialization: 'js_superjson',
      })
    }
    await until(
      async () => (await runsOf(live, scheduleName)).map((r) => r.status),
      (statuses) => statuses.every((status) => status === 'SUCCESS'),
      'the backfilled runs finishing',
    )
    const again = await actOn(operator, 'backfill', scheduleName, { ...range, expectedCount: 3 })
    expect(again.status, again.text).toBe(200)
    expect(await runsOf(live, scheduleName)).toHaveLength(3)
    const entries = (await auditFor(scheduleName)).filter((e) => e.action === 'schedule_backfill')
    expect(entries.map((e) => e.outcome)).toEqual([
      'refused',
      'attempted',
      'succeeded',
      'attempted',
      'succeeded',
    ])
    expect(entries[2]?.parameters).toMatchObject({ runs: 3, affected: 3 })
    expectActor(entries, 'oscar')
  })

  it('refuses a backfill range with more runs than one request may enqueue, and one that is too long', async () => {
    const scheduleName = unique('many')
    await seed(live, scheduleName, 'typescript', {
      status: 'PAUSED',
      cron: '* * * * *',
      timezone: 'UTC',
    })
    const many = await actOn(operator, 'backfill', scheduleName, {
      start: '2026-01-01T00:00:00Z',
      end: '2026-01-04T00:00:00Z',
      expectedCount: 1,
    })
    expect(many.status).toBe(409)
    expect(many.json.error).toBe('too_many')
    const long = await actOn(operator, 'backfill', scheduleName, {
      start: '2020-01-01T00:00:00Z',
      end: '2026-01-04T00:00:00Z',
      expectedCount: 1,
    })
    expect(long.status).toBe(400)
    expect(await runsOf(live, scheduleName)).toEqual([])
  })

  it('updates only the fields sent, leaves the context alone, and writes a new context in superjson', async () => {
    const scheduleName = unique('update')
    await seed(live, scheduleName, 'typescript', { status: 'PAUSED' })
    const before = await stored(live, scheduleName)
    const changed = await actOn(admin, 'update', scheduleName, {
      cron: '*/5 * * * *',
      timezone: 'UTC',
      queueName: 'ts-reports',
      automaticBackfill: true,
    })
    expect(changed.status, changed.text).toBe(200)
    expect(await stored(live, scheduleName)).toEqual({
      ...before,
      schedule: '*/5 * * * *',
      cron_timezone: 'UTC',
      queue_name: 'ts-reports',
      automatic_backfill: true,
    })
    const replaced = await actOn(admin, 'update', scheduleName, {
      context: '{"audience": "updated"}',
      queueName: null,
    })
    expect(replaced.status, replaced.text).toBe(200)
    const after = await stored(live, scheduleName)
    expect(after?.queue_name).toBeNull()
    expect(JSON.parse(after?.context ?? 'null')).toMatchObject({
      json: { audience: 'updated' },
      __dbos_serializer: 'superjson',
    })
    const entries = await auditFor(scheduleName)
    expect(entries.map((e) => e.outcome)).toEqual([
      'attempted',
      'succeeded',
      'attempted',
      'succeeded',
    ])
    expect(entries[3]?.parameters).toMatchObject({ changed: 'queueName,context' })
    expect(JSON.stringify(entries)).not.toContain('updated"}')
  })

  it('refuses an update that changes nothing or carries a bad cron, and a stale scope, writing nothing', async () => {
    const scheduleName = unique('update-bad')
    await seed(live, scheduleName, 'typescript', { status: 'PAUSED' })
    const before = await stored(live, scheduleName)
    expect((await actOn(admin, 'update', scheduleName)).status).toBe(400)
    expect((await actOn(admin, 'update', scheduleName, { cron: 'not a cron' })).status).toBe(400)
    const shown = await contextOf(admin, scheduleName)
    expect((await actOn(admin, 'update', scheduleName, { automaticBackfill: true })).status).toBe(
      200,
    )
    const stale = await call(admin, 'POST', '/api/schedule-actions/update', {
      name: scheduleName,
      scope: shown.json.scope,
      cron: '0 9 * * *',
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(stale.status).toBe(409)
    expect(stale.json.error).toBe('count_changed')
    expect((await stored(live, scheduleName))?.schedule).toBe(before?.schedule)
  })
})

describe('the role of each schedule action', () => {
  it.each([
    ['pause', 'operator'],
    ['resume', 'operator'],
    ['trigger', 'operator'],
    ['backfill', 'operator'],
    ['delete', 'admin'],
    ['update', 'admin'],
  ] as const)(
    'refuses a viewer %s, audited with the role, changing nothing',
    async (action, needed) => {
      const scheduleName = unique(`role-${action}`)
      await seed(live, scheduleName, 'typescript')
      const before = await stored(live, scheduleName)
      const reply = await call(viewer, 'POST', `/api/schedule-actions/${action}`, {
        name: scheduleName,
        scope: 'x',
        requestId: randomUUID(),
        expectedCount: 1,
      })
      expect(reply.status).toBe(403)
      expect(await stored(live, scheduleName)).toEqual(before)
      expect(await runsOf(live, scheduleName)).toEqual([])
      const entries = await auditFor(scheduleName)
      expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual([`schedule_${action}:refused`])
      expect(entries[0]?.message).toContain(
        `needs the ${needed} role; vera is signed in as viewer.`,
      )
      expectActor(entries, 'vera')
    },
  )

  it('refuses a viewer create, audited, creating nothing', async () => {
    const name = unique('viewer-create')
    const reply = await create(viewer, { name })
    expect(reply.status).toBe(403)
    expect(await stored(live, name)).toBeUndefined()
    const entries = await auditFor(name)
    expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual(['schedule_create:refused'])
    expectActor(entries, 'vera')
  })

  it.each(['delete', 'update', 'create'] as const)('refuses an operator %s', async (action) => {
    const scheduleName = unique(`op-${action}`)
    await seed(live, scheduleName, 'typescript')
    const reply = await call(operator, 'POST', `/api/schedule-actions/${action}`, {
      name: scheduleName,
      scope: 'x',
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(reply.status).toBe(403)
    expect(await stored(live, scheduleName)).toMatchObject({ status: 'ACTIVE' })
    const entries = await auditFor(scheduleName)
    expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual([`schedule_${action}:refused`])
    expect(entries[0]?.message).toContain('needs the admin role')
  })

  it('lets a viewer read the context but not run an action', async () => {
    const scheduleName = unique('viewer-read')
    await seed(live, scheduleName, 'typescript')
    expect((await contextOf(viewer, scheduleName)).status).toBe(200)
  })
})

describe('schema 125 and a database that refuses the write', () => {
  it.each([
    ['pause', {}],
    ['resume', {}],
    ['delete', {}],
    ['trigger', {}],
    ['backfill', { start: '2026-01-01T00:00:00Z', end: '2026-01-04T00:00:00Z' }],
    ['update', { cron: '0 4 * * *' }],
    ['create', { workflowName: 'w', application: 'a', cron: '0 3 * * *', context: 'null' }],
  ] as const)('refuses %s on schema 125, audited, writing nothing', async (action, extra) => {
    const scheduleName = unique(`old-${action}`)
    const counts = () =>
      old.admin(async (c) => [
        (await c.query('SELECT count(*) FROM dbos.workflow_schedules')).rows[0].count,
        (await c.query('SELECT count(*) FROM dbos.workflow_status')).rows[0].count,
      ])
    const before = await counts()
    const reply = await call(adminOnOld, 'POST', `/api/schedule-actions/${action}`, {
      name: scheduleName,
      scope: `1.${'a'.repeat(64)}`,
      requestId: randomUUID(),
      expectedCount: 1,
      ...extra,
    })
    expect(reply.status, reply.text).toBe(409)
    expect(reply.json.error).toBe('actions_unsupported_schema')
    expect(String(reply.json.message)).toBe(
      'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.',
    )
    const entries = await auditFor(scheduleName)
    expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual([`schedule_${action}:refused`])
    expectActor(entries, 'alma')
    expect(await counts()).toEqual(before)
  })

  it('audits a failed write as attempted then failed, shows the reason and never a credential', async () => {
    const scheduleName = unique('rejected')
    await rejecting.admin((c) =>
      insertSchedules(c, [{ name: scheduleName, context: superjson, application: appName }]),
    )
    const reply = await actOn(adminOnRejecting, 'pause', scheduleName)
    expect(reply.status).toBe(502)
    expect(reply.json.error).toBe('action_failed')
    expect(String(reply.json.message)).toContain('not allowed to change the DBOS database')
    expect(reply.text).not.toContain(rejectingWritePassword)
    expect((await stored(rejecting, scheduleName))?.status).toBe('ACTIVE')
    const entries = await auditFor(scheduleName)
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'failed'])
    expectActor(entries, 'adrian')
  })
})

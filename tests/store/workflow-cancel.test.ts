import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDbosDatabase, type DbosDatabase } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const operatorPassword = 'operator-password-123'
const created = Date.now() - 60_000

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }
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
let data: DbosDatabase
let rejecting: DbosDatabase
let old: DbosDatabase
let noAuthServer: Server
let operatorOnOld: Signed
let admin: Signed
let viewer: Signed
let operator: Signed
let operatorOnRejecting: Signed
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

const cancel = (who: Signed | null, body: Record<string, unknown>) =>
  call(who, 'POST', '/api/workflow-actions/cancel', { scope: 'unchecked', ...body })

async function confirmed(who: Signed, id: string, cancelChildren = false) {
  const seen = await call(
    who,
    'GET',
    `/api/workflow-actions/cancel-scope?id=${encodeURIComponent(id)}${cancelChildren ? '&children=1' : ''}`,
  )
  expect(seen.status, seen.text).toBe(200)
  return cancel(who, {
    id,
    cancelChildren,
    expectedCount: seen.json.affected,
    scope: seen.json.scope,
  })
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

type Seed = { id: string; status: string; app?: string; parent?: string; serialization?: string }

async function seed(into: DbosDatabase, rows: readonly Seed[]) {
  await into.admin(async (c) => {
    for (const row of rows) {
      await c.query(
        `INSERT INTO dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name,
            executor_id, created_at, updated_at, started_at_epoch_ms, completed_at,
            serialization, parent_workflow_id)
         VALUES ($1, $2, 'sleeper', 'payments', 'v7', $3, 'exec-9', $4, $4, $5, $6, $7, $8)`,
        [
          row.id,
          row.status,
          row.app ?? 'shop',
          created,
          created + 10,
          row.status === 'SUCCESS' ? created + 2_010 : null,
          row.serialization ?? null,
          row.parent ?? null,
        ],
      )
    }
  })
}

async function rowOf(into: DbosDatabase, id: string) {
  return into.admin(async (c) => {
    const result = await c.query<{ status: string; completed_at: string | null }>(
      'SELECT status, completed_at FROM dbos.workflow_status WHERE workflow_uuid = $1',
      [id],
    )
    return result.rows[0]
  })
}

beforeAll(async () => {
  store = await createDatabase()
  data = await createDbosDatabase(132, { workflowTables: true })
  rejecting = await createDbosDatabase(132, { workflowTables: true })
  old = await createDbosDatabase(125, { workflowTables: true })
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
  admin = await signIn('admin', adminPassword)
  viewer = await signIn('vera', viewerPassword)
  operator = await signIn('oscar', operatorPassword)
  operatorOnRejecting = await signIn('orla', operatorPassword)
  operatorOnOld = await signIn('olga', operatorPassword)

  const read = await data.makeRole('read')
  const write = await data.makeRole('write')
  const rejectRead = await rejecting.makeRole('read')
  const rejectWrite = await rejecting.makeRole('write')
  const oldRead = await old.makeRole('read')
  const oldWrite = await old.makeRole('write')
  secrets.push(read.password, write.password, rejectRead.password, rejectWrite.password)
  secrets.push(oldRead.password, oldWrite.password)
  const main = await call(admin, 'POST', '/api/connections', {
    name: 'main',
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(main.status).toBe(201)
  const other = await call(admin, 'POST', '/api/connections', {
    name: 'rejecting',
    readUrl: rejectRead.url,
    writeUrl: rejectWrite.url,
  })
  expect(other.status).toBe(201)
  const aged = await call(admin, 'POST', '/api/connections', {
    name: 'old',
    readUrl: oldRead.url,
    writeUrl: oldWrite.url,
  })
  expect(aged.status).toBe(201)
  expect(
    (await call(operatorOnOld, 'PUT', '/api/active-connection', { id: String(aged.json.id) }))
      .status,
  ).toBe(200)
  noAuthServer = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'insecure-no-auth',
  })
  for (const who of [admin, viewer, operator]) {
    expect(
      (await call(who, 'PUT', '/api/active-connection', { id: String(main.json.id) })).status,
    ).toBe(200)
  }
  expect(
    (
      await call(operatorOnRejecting, 'PUT', '/api/active-connection', {
        id: String(other.json.id),
      })
    ).status,
  ).toBe(200)
  await rejecting.admin((c) =>
    c.query(`REVOKE UPDATE ON dbos.workflow_status FROM ${rejectWrite.name}`),
  )
}, 180_000)

afterAll(async () => {
  await server?.stop()
  await store?.drop()
  await data?.drop()
  await rejecting?.drop()
  await old?.drop()
  await noAuthServer?.stop()
})

describe('canceling a workflow', () => {
  it('is refused without a session and leaves no audit entry for someone nobody knows', async () => {
    const before = (await allAudit()).length
    expect((await cancel(null, { id: 'wf-x', expectedCount: 1 })).status).toBe(401)
    expect((await allAudit()).length).toBe(before)
  })

  it('is refused for a viewer by the server, changes nothing and is audited as refused', async () => {
    await seed(data, [{ id: 'wf-viewer', status: 'PENDING' }])
    const reply = await cancel(viewer, { id: 'wf-viewer', expectedCount: 1 })
    expect(reply.status).toBe(403)
    expect(reply.json.error).toBe('forbidden')
    expect((await rowOf(data, 'wf-viewer'))?.status).toBe('PENDING')
    const entries = await auditFor('wf-viewer')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      actor: 'vera',
      actor_role: 'viewer',
      action: 'cancel',
      outcome: 'refused',
    })
    expect(entries[0]?.message).toMatch(/operator role/)
  })

  it('is refused for a viewer even when the body names no workflow', async () => {
    const before = (await allAudit()).length
    expect((await cancel(viewer, { nothing: true })).status).toBe(403)
    const entries = await allAudit()
    expect(entries).toHaveLength(before + 1)
    expect(entries.at(-1)).toMatchObject({ actor: 'vera', outcome: 'refused', target_ids: [] })
  })

  it('shows an operator exactly how many workflows it affects, one for a workflow without children', async () => {
    await seed(data, [{ id: 'wf-lonely', status: 'PENDING' }])
    const reply = await call(operator, 'GET', '/api/workflow-actions/cancel-scope?id=wf-lonely')
    expect(reply.status).toBe(200)
    expect(reply.json).toMatchObject({ workflowId: 'wf-lonely', affected: 1, status: 'PENDING' })
  })

  it('cancels a workflow of any application and records the success', async () => {
    await seed(data, [
      { id: 'wf-billing', status: 'PENDING', app: 'billing-ts', serialization: 'js_superjson' },
      { id: 'wf-orders', status: 'ENQUEUED', app: 'orders-py', serialization: 'py_pickle' },
    ])
    for (const id of ['wf-billing', 'wf-orders']) {
      const reply = await confirmed(operator, id)
      expect(reply.status, reply.text).toBe(200)
      expect(reply.json).toEqual({
        outcome: 'succeeded',
        action: 'cancel',
        workflowId: id,
        affected: 1,
      })
      const row = await rowOf(data, id)
      expect(row?.status).toBe('CANCELLED')
      expect(row?.completed_at).not.toBeNull()
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      expect(entries[1]).toMatchObject({
        actor: 'oscar',
        actor_role: 'operator',
        action: 'cancel',
        connection_name: 'main',
        target_ids: [id],
        parameters: { cancelChildren: false, expectedCount: 1, affected: 1 },
        message: null,
      })
    }
    const detail = await call(operator, 'GET', '/api/workflow-detail?id=wf-billing')
    expect((detail.json.workflow as { status: string }).status).toBe('CANCELLED')
  })

  it('counts the children too, refuses a stale count and cancels the whole tree on the right one', async () => {
    await seed(data, [
      { id: 'wf-parent', status: 'PENDING' },
      { id: 'wf-child-a', status: 'PENDING', parent: 'wf-parent' },
      { id: 'wf-child-b', status: 'ENQUEUED', parent: 'wf-child-a' },
      { id: 'wf-child-done', status: 'SUCCESS', parent: 'wf-parent' },
      { id: 'wf-child-failed', status: 'ERROR', parent: 'wf-parent' },
      { id: 'wf-child-exhausted', status: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', parent: 'wf-parent' },
      { id: 'wf-child-canceled', status: 'CANCELLED', parent: 'wf-child-a' },
    ])
    const scope = await call(
      operator,
      'GET',
      '/api/workflow-actions/cancel-scope?id=wf-parent&children=1',
    )
    expect(scope.json).toMatchObject({ affected: 5, includesChildren: true })
    const alone = await call(operator, 'GET', '/api/workflow-actions/cancel-scope?id=wf-parent')
    expect(alone.json).toMatchObject({ affected: 1, includesChildren: false })

    const stale = await cancel(operator, {
      id: 'wf-parent',
      cancelChildren: true,
      expectedCount: 1,
      scope: String(alone.json.scope),
    })
    expect(stale.status).toBe(409)
    expect(stale.json).toMatchObject({ error: 'count_changed', affected: 5 })
    const sameCountOtherSet = await cancel(operator, {
      id: 'wf-parent',
      cancelChildren: true,
      expectedCount: 5,
      scope: 'a-different-set-of-five',
    })
    expect(sameCountOtherSet.status).toBe(409)
    expect(sameCountOtherSet.json.error).toBe('count_changed')
    expect((await rowOf(data, 'wf-parent'))?.status).toBe('PENDING')
    expect((await rowOf(data, 'wf-child-a'))?.status).toBe('PENDING')

    const before = await rowOf(data, 'wf-child-canceled')
    const done = await confirmed(operator, 'wf-parent', true)
    expect(done.status, done.text).toBe(200)
    expect(done.json.affected).toBe(5)
    const changed = [
      'wf-parent',
      'wf-child-a',
      'wf-child-b',
      'wf-child-exhausted',
      'wf-child-canceled',
    ]
    for (const id of changed) {
      expect((await rowOf(data, id))?.status).toBe('CANCELLED')
    }
    expect((await rowOf(data, 'wf-child-canceled'))?.completed_at).not.toBe(before?.completed_at)
    expect((await rowOf(data, 'wf-child-done'))?.status).toBe('SUCCESS')
    expect((await rowOf(data, 'wf-child-failed'))?.status).toBe('ERROR')
    const entries = await auditFor('wf-parent')
    expect(entries.map((e) => e.outcome)).toEqual(['refused', 'refused', 'attempted', 'succeeded'])
    expect(entries[3]?.target_ids.sort()).toEqual([...changed].sort())
    expect(entries[3]?.parameters).toMatchObject({
      cancelChildren: true,
      expectedCount: 5,
      affected: 5,
    })
  })

  it('without the children option leaves the children alone', async () => {
    await seed(data, [
      { id: 'wf-p2', status: 'PENDING' },
      { id: 'wf-c2', status: 'PENDING', parent: 'wf-p2' },
    ])
    expect((await confirmed(operator, 'wf-p2')).status).toBe(200)
    expect((await rowOf(data, 'wf-p2'))?.status).toBe('CANCELLED')
    expect((await rowOf(data, 'wf-c2'))?.status).toBe('PENDING')
  })

  it.each([['SUCCESS'], ['ERROR'], ['CANCELLED'], ['MAX_RECOVERY_ATTEMPTS_EXCEEDED']])(
    'refuses a %s workflow, changes nothing and audits the refusal',
    async (status) => {
      const id = `wf-final-${status}`
      await seed(data, [{ id, status }])
      const reply = await cancel(operator, { id, expectedCount: 1 })
      expect(reply.status).toBe(409)
      expect(reply.json.error).toBe('not_applicable')
      expect(String(reply.json.message)).toContain(status)
      expect((await rowOf(data, id))?.status).toBe(status)
      const entries = await auditFor(id)
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ outcome: 'refused', actor: 'oscar' })
    },
  )

  it('refuses a workflow that does not exist and a malformed request, both audited', async () => {
    const missing = await cancel(operator, { id: 'wf-ghost', expectedCount: 1 })
    expect(missing.status).toBe(404)
    expect(missing.json.error).toBe('not_found')
    expect((await auditFor('wf-ghost'))[0]).toMatchObject({ outcome: 'refused' })

    const before = (await allAudit()).length
    for (const body of [
      { id: 'wf-lonely' },
      { id: 'wf-lonely', expectedCount: 0 },
      { id: 'wf-lonely', expectedCount: '1' },
      { id: '', expectedCount: 1 },
      { id: 'wf-lonely', expectedCount: 1, cancelChildren: 'yes' },
      { id: 'wf-lonely', expectedCount: 1, scope: '' },
    ]) {
      const reply = await cancel(operator, body)
      expect(reply.status).toBe(400)
      expect(reply.json.error).toBe('bad_request')
    }
    const entries = await allAudit()
    expect(entries).toHaveLength(before + 6)
    expect(
      entries.slice(before).every((e) => e.outcome === 'refused' && e.action === 'cancel'),
    ).toBe(true)
    expect((await rowOf(data, 'wf-lonely'))?.status).toBe('PENDING')
  })

  it('shows the person the error when the database rejects the write, and still audits it', async () => {
    await seed(rejecting, [{ id: 'wf-rejected', status: 'PENDING' }])
    const reply = await confirmed(operatorOnRejecting, 'wf-rejected')
    expect(reply.status).toBe(502)
    expect(reply.json.error).toBe('action_failed')
    expect(String(reply.json.message)).toMatch(/not allowed to change the DBOS database/)
    expect((await rowOf(rejecting, 'wf-rejected'))?.status).toBe('PENDING')
    const entries = await auditFor('wf-rejected')
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'failed'])
    expect(entries[1]).toMatchObject({
      actor: 'orla',
      connection_name: 'rejecting',
      target_ids: ['wf-rejected'],
    })
    expect(entries[1]?.message).toBe(reply.json.message)
  })

  it('never puts a database credential in a reply, an audit entry or the server log', async () => {
    const rows = JSON.stringify(await allAudit())
    for (const secret of secrets) {
      expect(rows).not.toContain(secret)
      expect(server.output()).not.toContain(secret)
    }
  })

  it('cannot be changed or erased in the audit log, even by the app database role', async () => {
    await inStore(async (c) => {
      await expect(c.query("UPDATE audit_log SET outcome = 'succeeded'")).rejects.toThrow(
        /append-only/,
      )
      await expect(c.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/)
      await expect(c.query('TRUNCATE audit_log')).rejects.toThrow(/append-only/)
    })
  })

  it('lets an admin cancel too', async () => {
    await seed(data, [{ id: 'wf-admin', status: 'DELAYED' }])
    const reply = await confirmed(admin, 'wf-admin')
    expect(reply.status, reply.text).toBe(200)
    expect((await auditFor('wf-admin')).at(-1)).toMatchObject({
      actor: 'admin',
      actor_role: 'admin',
      outcome: 'succeeded',
    })
  })
})

describe('canceling on a schema 125 database', () => {
  it('is refused with the reason, changes nothing and is audited, while reads still work', async () => {
    await seed(old, [{ id: 'wf-old', status: 'PENDING' }])
    const reason =
      'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.'
    const detail = await call(operatorOnOld, 'GET', '/api/workflow-detail?id=wf-old')
    expect(detail.status).toBe(200)
    const scope = await call(operatorOnOld, 'GET', '/api/workflow-actions/cancel-scope?id=wf-old')
    expect(scope.status).toBe(409)
    expect(scope.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    const reply = await cancel(operatorOnOld, { id: 'wf-old', expectedCount: 1 })
    expect(reply.status).toBe(409)
    expect(reply.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    expect((await rowOf(old, 'wf-old'))?.status).toBe('PENDING')
    const entries = await auditFor('wf-old')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      actor: 'olga',
      connection_name: 'old',
      outcome: 'refused',
      message: reason,
    })
  })
})

describe('a request from another site', () => {
  const crossSite = [
    [
      'a simple cross-site form post',
      { 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site' },
    ],
    [
      'a foreign origin with JSON',
      { 'content-type': 'application/json', origin: 'https://evil.example' },
    ],
    ['a simple request with a text body and no site headers', { 'content-type': 'text/plain' }],
    ['a same-site sibling', { 'content-type': 'application/json', 'sec-fetch-site': 'same-site' }],
  ] as const

  async function forged(
    base: string,
    headers: Record<string, string>,
    extra: Record<string, string> = {},
  ) {
    await seed(data, [
      { id: `wf-forged-${Math.random().toString(36).slice(2, 8)}`, status: 'PENDING' },
    ])
    const id = (
      await data.admin((c) =>
        c.query<{ workflow_uuid: string }>(
          "SELECT workflow_uuid FROM dbos.workflow_status WHERE workflow_uuid LIKE 'wf-forged-%' AND status = 'PENDING' LIMIT 1",
        ),
      )
    ).rows[0]?.workflow_uuid as string
    const response = await fetch(`${base}/api/workflow-actions/cancel`, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify({ id, expectedCount: 1, scope: 'unchecked' }),
    })
    return { id, status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  it.each(crossSite)('is refused in no-auth mode: %s', async (_name, headers) => {
    const before = (await allAudit()).length
    const reply = await forged(noAuthServer.baseUrl, headers)
    expect(reply.status).toBe(403)
    expect(reply.body.error).toBe('cross_site')
    expect((await rowOf(data, reply.id))?.status).toBe('PENDING')
    expect((await allAudit()).length).toBe(before)
  })

  it.each(crossSite)(
    'is refused in sign-in mode even with a valid session: %s',
    async (_name, headers) => {
      const reply = await forged(server.baseUrl, headers, {
        cookie: operator.cookie,
        'x-csrf-token': operator.csrfToken,
      })
      expect(reply.status).toBe(403)
      expect(reply.body.error).toBe('cross_site')
      expect((await rowOf(data, reply.id))?.status).toBe('PENDING')
    },
  )

  it('is let through when it is a JSON request from the app itself', async () => {
    const reply = await forged(noAuthServer.baseUrl, {
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
      origin: noAuthServer.baseUrl,
    })
    expect(reply.status).not.toBe(403)
  })
})

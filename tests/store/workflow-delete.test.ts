import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDbosDatabase, type DbosDatabase } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const secondAdminPassword = 'second-admin-password-1'
const viewerPassword = 'viewer-password-123'
const operatorPassword = 'operator-password-123'
const created = Date.now() - 60_000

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
let data: DbosDatabase
let rejecting: DbosDatabase
let old: DbosDatabase
let admin: Signed
let viewer: Signed
let operator: Signed
let adminOnRejecting: Signed
let adminOnOld: Signed
const secrets: string[] = []
const replies: string[] = []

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
  replies.push(text)
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text)
  } catch {
    json = {}
  }
  return { status: response.status, text, json } satisfies Reply
}

const remove = (who: Signed | null, body: Record<string, unknown>) =>
  call(who, 'POST', '/api/workflow-actions/delete', { scope: 'unchecked', ...body })

const scopeOfDeletion = (who: Signed | null, id: string, deleteChildren = false) =>
  call(
    who,
    'GET',
    `/api/workflow-actions/delete-scope?id=${encodeURIComponent(id)}${deleteChildren ? '&children=1' : ''}`,
  )

async function confirmed(who: Signed, id: string, deleteChildren = false) {
  const seen = await scopeOfDeletion(who, id, deleteChildren)
  expect(seen.status, seen.text).toBe(200)
  return remove(who, {
    id,
    deleteChildren,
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
      `SELECT actor, actor_id::text AS actor_id, actor_role, action, connection_name, target_ids, parameters, outcome, message
         FROM audit_log WHERE $1 = ANY(target_ids) ORDER BY id`,
      [id],
    )
    return result.rows
  })
}

async function allAudit(): Promise<Audit[]> {
  return inStore(async (c) => {
    const result = await c.query<Audit>(
      `SELECT actor, actor_id::text AS actor_id, actor_role, action, connection_name, target_ids, parameters, outcome, message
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
         VALUES ($1, $2, 'order', 'payments', 'v7', $3, 'exec-9', $4, $4, $5, $6, $7, $8)`,
        [
          row.id,
          row.status,
          row.app ?? 'shop',
          created,
          created + 10,
          created + 2_010,
          row.serialization ?? null,
          row.parent ?? null,
        ],
      )
      await c.query('INSERT INTO dbos.workflow_input (workflow_uuid, inputs) VALUES ($1, $2)', [
        row.id,
        '{"args":[1]}',
      ])
      await c.query('INSERT INTO dbos.workflow_output (workflow_uuid, output) VALUES ($1, $2)', [
        row.id,
        '42',
      ])
      for (const step of [0, 1]) {
        await c.query(
          'INSERT INTO dbos.operation_outputs (workflow_uuid, function_id, function_name) VALUES ($1, $2, $3)',
          [row.id, step, `step_${step}`],
        )
      }
    }
  })
}

type Left = { status: number; input: number; output: number; steps: number }

async function leftOf(into: DbosDatabase, id: string): Promise<Left> {
  return into.admin(async (c) => {
    const count = async (table: string) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT count(*) AS n FROM dbos.${table} WHERE workflow_uuid = $1`,
            [id],
          )
        ).rows[0]?.n,
      )
    return {
      status: await count('workflow_status'),
      input: await count('workflow_input'),
      output: await count('workflow_output'),
      steps: await count('operation_outputs'),
    }
  })
}

const gone: Left = { status: 0, input: 0, output: 0, steps: 0 }
const present: Left = { status: 1, input: 1, output: 1, steps: 2 }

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
      ['adela', secondAdminPassword, 'admin'],
      ['adrian', secondAdminPassword, 'admin'],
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
  adminOnRejecting = await signIn('adela', secondAdminPassword)
  adminOnOld = await signIn('adrian', secondAdminPassword)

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
    (await call(adminOnOld, 'PUT', '/api/active-connection', { id: String(aged.json.id) })).status,
  ).toBe(200)
  for (const who of [admin, viewer, operator]) {
    expect(
      (await call(who, 'PUT', '/api/active-connection', { id: String(main.json.id) })).status,
    ).toBe(200)
  }
  expect(
    (await call(adminOnRejecting, 'PUT', '/api/active-connection', { id: String(other.json.id) }))
      .status,
  ).toBe(200)
  await rejecting.admin((c) =>
    c.query(`REVOKE DELETE ON dbos.workflow_status FROM ${rejectWrite.name}`),
  )
}, 180_000)

afterAll(async () => {
  await server?.stop()
  await store?.drop()
  await data?.drop()
  await rejecting?.drop()
  await old?.drop()
})

describe('deleting a workflow', () => {
  it('is refused without a session and leaves no audit entry for someone nobody knows', async () => {
    const before = (await allAudit()).length
    expect((await remove(null, { id: 'wf-x', expectedCount: 1 })).status).toBe(401)
    expect((await scopeOfDeletion(null, 'wf-x')).status).toBe(401)
    expect((await allAudit()).length).toBe(before)
  })

  it.each([
    ['viewer', () => viewer],
    ['operator', () => operator],
  ])(
    'is refused for a %s by the server, deletes nothing and is audited as refused',
    async (role, who) => {
      const id = `wf-refused-${role}`
      await seed(data, [{ id, status: 'SUCCESS' }])
      const reply = await remove(who(), { id, expectedCount: 1 })
      expect(reply.status).toBe(403)
      expect(reply.json.error).toBe('forbidden')
      expect(await leftOf(data, id)).toEqual(present)
      const entries = await auditFor(id)
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        actor_role: role,
        action: 'delete',
        outcome: 'refused',
      })
      expect(entries[0]?.message).toMatch(/admin role/)
    },
  )

  it.each([
    ['a viewer', 'viewer', () => viewer],
    ['an operator', 'operator', () => operator],
  ])('keeps the count of a deletion from %s too', async (_who, role, signed) => {
    const id = `wf-count-hidden-${role}`
    await seed(data, [{ id, status: 'SUCCESS' }])
    const reply = await scopeOfDeletion(signed(), id)
    expect(reply.status).toBe(403)
    expect(reply.json).not.toHaveProperty('affected')
    expect(reply.json).not.toHaveProperty('scope')
  })

  it.each([
    ['a viewer', 'viewer', () => viewer],
    ['an operator', 'operator', () => operator],
  ])(
    'keeps the count from %s on the trailing-slash form of the route',
    async (_who, role, signed) => {
      const id = `wf-count-slash-${role}`
      await seed(data, [{ id, status: 'SUCCESS' }])
      const path = `/api/workflow-actions/delete-scope/?id=${id}`
      const reply = await call(signed(), 'GET', path)
      expect(reply.status).toBe(403)
      expect(reply.json).not.toHaveProperty('affected')
      expect(reply.json).not.toHaveProperty('scope')
      expect((await call(admin, 'GET', path)).status).toBe(200)
    },
  )

  it('shows an admin exactly how many workflows it affects, one for a workflow without children', async () => {
    await seed(data, [{ id: 'wf-lonely', status: 'SUCCESS' }])
    const reply = await scopeOfDeletion(admin, 'wf-lonely')
    expect(reply.status).toBe(200)
    expect(reply.json).toMatchObject({
      workflowId: 'wf-lonely',
      affected: 1,
      status: 'SUCCESS',
      includesChildren: false,
    })
  })

  it.each([
    ['Python', 'wf-py', 'orders-py', 'py_pickle'],
    ['TypeScript', 'wf-ts', 'billing-ts', 'js_superjson'],
  ])(
    'deletes a %s workflow with its input, output and steps, and records the success',
    async (_language, id, app, serialization) => {
      await seed(data, [{ id, status: 'SUCCESS', app, serialization }])
      expect(await leftOf(data, id)).toEqual(present)
      expect((await call(admin, 'GET', '/api/workflows')).text).toContain(`"${id}"`)
      const reply = await confirmed(admin, id)
      expect(reply.status, reply.text).toBe(200)
      expect(reply.json).toEqual({
        outcome: 'succeeded',
        action: 'delete',
        workflowId: id,
        affected: 1,
        note: null,
      })
      expect(await leftOf(data, id)).toEqual(gone)
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      const adminId = await inStore(
        async (c) =>
          (
            await c.query<{ id: string }>(
              "SELECT id::text AS id FROM users WHERE username = 'admin'",
            )
          ).rows[0]?.id,
      )
      expect(adminId).toBeDefined()
      expect(entries.map((e) => e.actor_id)).toEqual([adminId, adminId])
      expect(entries[1]).toMatchObject({
        actor: 'admin',
        actor_role: 'admin',
        action: 'delete',
        connection_name: 'main',
        target_ids: [id],
        parameters: { deleteChildren: false, expectedCount: 1, affected: 1 },
        message: null,
      })
      const detail = await call(admin, 'GET', `/api/workflow-detail?id=${id}`)
      expect(detail.status).toBe(404)
      expect(detail.json.error).toBe('not_found')
      const list = await call(admin, 'GET', '/api/workflows')
      expect(list.text).not.toContain(`"${id}"`)
    },
  )

  it('counts the children too, refuses a stale count and deletes the whole tree on the right one', async () => {
    await seed(data, [
      { id: 'wf-parent', status: 'SUCCESS' },
      { id: 'wf-child-a', status: 'SUCCESS', parent: 'wf-parent' },
      { id: 'wf-child-b', status: 'ERROR', parent: 'wf-child-a' },
      { id: 'wf-child-c', status: 'CANCELLED', parent: 'wf-parent' },
      { id: 'wf-child-d', status: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', parent: 'wf-child-c' },
      { id: 'wf-bystander', status: 'SUCCESS' },
    ])
    const ids = ['wf-parent', 'wf-child-a', 'wf-child-b', 'wf-child-c', 'wf-child-d']
    const scope = await scopeOfDeletion(admin, 'wf-parent', true)
    expect(scope.json).toMatchObject({ affected: 5, includesChildren: true })
    const alone = await scopeOfDeletion(admin, 'wf-parent')
    expect(alone.json).toMatchObject({ affected: 1, includesChildren: false })

    const stale = await remove(admin, {
      id: 'wf-parent',
      deleteChildren: true,
      expectedCount: 1,
      scope: String(alone.json.scope),
    })
    expect(stale.status).toBe(409)
    expect(stale.json).toMatchObject({ error: 'count_changed', affected: 5 })
    const sameCountOtherSet = await remove(admin, {
      id: 'wf-parent',
      deleteChildren: true,
      expectedCount: 5,
      scope: 'a-different-set-of-five',
    })
    expect(sameCountOtherSet.status).toBe(409)
    expect(sameCountOtherSet.json.error).toBe('count_changed')
    for (const id of ids) {
      expect(await leftOf(data, id)).toEqual(present)
    }

    const done = await confirmed(admin, 'wf-parent', true)
    expect(done.status, done.text).toBe(200)
    expect(done.json.affected).toBe(5)
    for (const id of ids) {
      expect(await leftOf(data, id)).toEqual(gone)
    }
    expect(await leftOf(data, 'wf-bystander')).toEqual(present)
    const entries = await auditFor('wf-parent')
    expect(entries.map((e) => e.outcome)).toEqual(['refused', 'refused', 'attempted', 'succeeded'])
    expect(entries[3]?.target_ids.sort()).toEqual([...ids].sort())
    expect(entries[3]?.parameters).toMatchObject({
      deleteChildren: true,
      expectedCount: 5,
      affected: 5,
    })
  })

  it('without the children option leaves the children in place', async () => {
    await seed(data, [
      { id: 'wf-p2', status: 'SUCCESS' },
      { id: 'wf-c2', status: 'SUCCESS', parent: 'wf-p2' },
    ])
    expect((await confirmed(admin, 'wf-p2')).status).toBe(200)
    expect(await leftOf(data, 'wf-p2')).toEqual(gone)
    expect(await leftOf(data, 'wf-c2')).toEqual(present)
  })

  it('refuses a stale confirmation when the workflow changed after the count was shown', async () => {
    await seed(data, [{ id: 'wf-changed', status: 'ERROR' }])
    const seen = await scopeOfDeletion(admin, 'wf-changed')
    await data.admin((c) =>
      c.query(
        "UPDATE dbos.workflow_status SET updated_at = updated_at + 5 WHERE workflow_uuid = 'wf-changed'",
      ),
    )
    const reply = await remove(admin, {
      id: 'wf-changed',
      expectedCount: 1,
      scope: seen.json.scope,
    })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('count_changed')
    expect(await leftOf(data, 'wf-changed')).toEqual(present)
  })

  it('refuses to delete the children of a workflow while one of them has not finished', async () => {
    await seed(data, [
      { id: 'wf-busy-parent', status: 'SUCCESS' },
      { id: 'wf-busy-child', status: 'PENDING', parent: 'wf-busy-parent' },
    ])
    const scope = await scopeOfDeletion(admin, 'wf-busy-parent', true)
    expect(scope.status).toBe(409)
    expect(scope.json.error).toBe('not_applicable')
    expect(String(scope.json.message)).toContain('not finished')
    const reply = await remove(admin, {
      id: 'wf-busy-parent',
      deleteChildren: true,
      expectedCount: 2,
    })
    expect(reply.status).toBe(409)
    expect(await leftOf(data, 'wf-busy-parent')).toEqual(present)
    expect(await leftOf(data, 'wf-busy-child')).toEqual(present)
    expect((await auditFor('wf-busy-parent')).at(-1)).toMatchObject({ outcome: 'refused' })
  })

  it('refuses a workflow whose parent has not finished, and deletes it once the parent has', async () => {
    await seed(data, [
      { id: 'wf-run-parent', status: 'PENDING' },
      { id: 'wf-run-child', status: 'SUCCESS', parent: 'wf-run-parent' },
    ])
    const scope = await scopeOfDeletion(admin, 'wf-run-child')
    expect(scope.status).toBe(409)
    expect(scope.json.error).toBe('not_applicable')
    expect(String(scope.json.message)).toContain('parent workflow is PENDING')
    const reply = await remove(admin, { id: 'wf-run-child', expectedCount: 1 })
    expect(reply.status).toBe(409)
    expect(await leftOf(data, 'wf-run-child')).toEqual(present)
    expect((await auditFor('wf-run-child')).at(-1)).toMatchObject({ outcome: 'refused' })
    await data.admin((c) =>
      c.query(
        "UPDATE dbos.workflow_status SET status = 'CANCELLED' WHERE workflow_uuid = 'wf-run-parent'",
      ),
    )
    expect((await confirmed(admin, 'wf-run-child')).status).toBe(200)
    expect(await leftOf(data, 'wf-run-child')).toEqual(gone)
  })

  it('puts the parent into the scope hash, so a parent that changed after the count is refused', async () => {
    await seed(data, [
      { id: 'wf-hash-parent', status: 'ERROR' },
      { id: 'wf-hash-child', status: 'SUCCESS', parent: 'wf-hash-parent' },
    ])
    const seen = await scopeOfDeletion(admin, 'wf-hash-child')
    expect(seen.status).toBe(200)
    await data.admin((c) =>
      c.query(
        "UPDATE dbos.workflow_status SET status = 'CANCELLED' WHERE workflow_uuid = 'wf-hash-parent'",
      ),
    )
    const reply = await remove(admin, {
      id: 'wf-hash-child',
      expectedCount: 1,
      scope: seen.json.scope,
    })
    expect(reply.status).toBe(409)
    expect(reply.json.error).toBe('count_changed')
    expect(await leftOf(data, 'wf-hash-child')).toEqual(present)
  })

  async function seedChain(root: string, levels: number) {
    await seed(data, [{ id: root, status: 'SUCCESS' }])
    await data.admin(async (c) => {
      await c.query(
        `INSERT INTO dbos.workflow_status
           (workflow_uuid, status, name, created_at, updated_at, parent_workflow_id)
         SELECT $2 || '-' || n, 'SUCCESS', 'deep', $1, $1,
                CASE WHEN n = 1 THEN $2 ELSE $2 || '-' || (n - 1) END
           FROM generate_series(1, $3::int) AS n`,
        [created, root, levels],
      )
      await c.query('ANALYZE dbos.workflow_status')
    })
  }

  it('allows a tree of exactly 1,000 levels', async () => {
    await seedChain('wf-exact', 1_000)
    const reply = await scopeOfDeletion(admin, 'wf-exact', true)
    expect(reply.status).toBe(200)
    expect(reply.json.affected).toBe(1_001)
  })

  it('refuses a tree nested more than 1,000 levels deep and says why', async () => {
    await seedChain('wf-deep', 1_001)
    const reply = await scopeOfDeletion(admin, 'wf-deep', true)
    expect(reply.status).toBe(422)
    expect(reply.json.error).toBe('too_many')
    expect(String(reply.json.message)).toContain('more than 1,000 levels deep')
    expect(String(reply.json.message)).not.toContain('10,000')
    expect(await leftOf(data, 'wf-deep')).toEqual(present)
  })

  it.each([['PENDING'], ['ENQUEUED'], ['DELAYED'], ['SUSPENDED']])(
    'refuses a %s workflow, deletes nothing and audits the refusal',
    async (status) => {
      const id = `wf-live-${status}`
      await seed(data, [{ id, status }])
      const reply = await remove(admin, { id, expectedCount: 1 })
      expect(reply.status).toBe(409)
      expect(reply.json.error).toBe('not_applicable')
      expect(String(reply.json.message)).toContain(status)
      expect(await leftOf(data, id)).toEqual(present)
      const entries = await auditFor(id)
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ outcome: 'refused', actor: 'admin' })
    },
  )

  it('refuses a workflow that does not exist and a malformed request, both audited', async () => {
    const missing = await remove(admin, { id: 'wf-ghost', expectedCount: 1 })
    expect(missing.status).toBe(404)
    expect(missing.json.error).toBe('not_found')
    expect((await auditFor('wf-ghost'))[0]).toMatchObject({ outcome: 'refused', action: 'delete' })

    const before = (await allAudit()).length
    for (const body of [
      { id: 'wf-lonely' },
      { id: 'wf-lonely', expectedCount: 0 },
      { id: 'wf-lonely', expectedCount: '1' },
      { id: '', expectedCount: 1 },
      { id: 'wf-lonely', expectedCount: 1, deleteChildren: 'yes' },
      { id: 'wf-lonely', expectedCount: 1, scope: '' },
    ]) {
      const reply = await remove(admin, body)
      expect(reply.status).toBe(400)
      expect(reply.json.error).toBe('bad_request')
    }
    const entries = await allAudit()
    expect(entries).toHaveLength(before + 6)
    expect(
      entries.slice(before).every((e) => e.outcome === 'refused' && e.action === 'delete'),
    ).toBe(true)
    expect(await leftOf(data, 'wf-lonely')).toEqual(present)
  })

  it('shows the person the error when the database rejects the delete, keeps every row and still audits it', async () => {
    await seed(rejecting, [{ id: 'wf-rejected', status: 'SUCCESS' }])
    const reply = await confirmed(adminOnRejecting, 'wf-rejected')
    expect(reply.status).toBe(502)
    expect(reply.json.error).toBe('action_failed')
    expect(String(reply.json.message)).toMatch(/not allowed to change the DBOS database/)
    expect(await leftOf(rejecting, 'wf-rejected')).toEqual(present)
    const entries = await auditFor('wf-rejected')
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'failed'])
    expect(entries[1]).toMatchObject({
      actor: 'adela',
      connection_name: 'rejecting',
      target_ids: ['wf-rejected'],
    })
    expect(entries[1]?.message).toBe(reply.json.message)
  })

  it('never puts a database credential in a reply, an audit entry or the server log', async () => {
    const rows = JSON.stringify(await allAudit())
    expect(replies.length).toBeGreaterThan(20)
    for (const secret of secrets) {
      expect(replies.join('\n')).not.toContain(secret)
      expect(rows).not.toContain(secret)
      expect(server.output()).not.toContain(secret)
    }
  })
})

describe('deleting on a schema 125 database', () => {
  it('is refused with the reason, deletes nothing and is audited, while reads still work', async () => {
    await seed(old, [{ id: 'wf-old', status: 'SUCCESS' }])
    const reason =
      'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.'
    const detail = await call(adminOnOld, 'GET', '/api/workflow-detail?id=wf-old')
    expect(detail.status).toBe(200)
    const scope = await scopeOfDeletion(adminOnOld, 'wf-old')
    expect(scope.status).toBe(409)
    expect(scope.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    const reply = await remove(adminOnOld, { id: 'wf-old', expectedCount: 1 })
    expect(reply.status).toBe(409)
    expect(reply.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    expect(await leftOf(old, 'wf-old')).toEqual(present)
    const entries = await auditFor('wf-old')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      actor: 'adrian',
      connection_name: 'old',
      outcome: 'refused',
      message: reason,
    })
  })
})

describe('a deletion request from another site', () => {
  it.each([
    [
      'a simple cross-site form post',
      { 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site' },
    ],
    [
      'a foreign origin with JSON',
      { 'content-type': 'application/json', origin: 'https://evil.example' },
    ],
    ['a same-site sibling', { 'content-type': 'application/json', 'sec-fetch-site': 'same-site' }],
  ])('is refused in sign-in mode even with an admin session: %s', async (_name, headers) => {
    const id = `wf-forged-${Math.random().toString(36).slice(2, 8)}`
    await seed(data, [{ id, status: 'SUCCESS' }])
    const before = (await allAudit()).length
    const response = await fetch(`${server.baseUrl}/api/workflow-actions/delete`, {
      method: 'POST',
      headers: { ...headers, cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ id, expectedCount: 1, scope: 'unchecked' }),
    })
    expect(response.status).toBe(403)
    expect(((await response.json()) as { error: string }).error).toBe('cross_site')
    expect(await leftOf(data, id)).toEqual(present)
    expect((await allAudit()).length).toBe(before)
  })
})

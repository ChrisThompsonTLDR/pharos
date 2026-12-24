import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import {
  api,
  loadStack,
  query,
  type Signed,
  signInApi,
  urlWithDatabase,
  withClient,
} from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wfd_${tag}`
const connectionName = `workflow-delete-${tag}`
const pane = '[data-pane="selected"]'
const cardOf = (id: string) => `[data-workflow-id="${id}"]`
const viewerLogin = { username: `viewer-${tag}`, password: `viewer-password-${tag}` }
const operatorLogin = { username: `operator-${tag}`, password: `operator-password-${tag}` }

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''

const writeRole = () => new URL(fixture.frozenWriteUrl).username
const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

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

const auditFor = (id: string) =>
  query<Audit>(
    fixture.storeUrl,
    `select actor, actor_id::text as actor_id, actor_role, action, connection_name, target_ids, parameters, outcome, message
       from audit_log where $1 = any(target_ids) order by id`,
    [id],
  )

type Related = { events: number; history: number; streams: number; notifications: number }

async function relatedOf(ids: readonly string[]): Promise<Related> {
  const count = async (table: string, column: string) =>
    Number(
      (
        await query<{ n: string }>(
          adminFor(clone),
          `select count(*) as n from dbos.${table} where ${column} = any($1::text[])`,
          [ids],
        )
      )[0]?.n,
    )
  return {
    events: await count('workflow_events', 'workflow_uuid'),
    history: await count('workflow_events_history', 'workflow_uuid'),
    streams: await count('streams', 'workflow_uuid'),
    notifications: await count('notifications', 'destination_uuid'),
  }
}

async function addNotification(id: string) {
  await withClient(adminFor(clone), (c) =>
    c.query(
      "insert into dbos.notifications (destination_uuid, topic, message) values ($1, 'note', 'kept?')",
      [id],
    ),
  )
}

const userIdOf = async (username: string) =>
  (
    await query<{ id: string }>(
      fixture.storeUrl,
      'select id::text as id from users where username = $1',
      [username],
    )
  )[0]?.id

type Left = { status: number; input: number; output: number; steps: number }

async function leftOf(ids: readonly string[]): Promise<Left> {
  const count = async (table: string) =>
    Number(
      (
        await query<{ n: string }>(
          adminFor(clone),
          `select count(*) as n from dbos.${table} where workflow_uuid = any($1::text[])`,
          [ids],
        )
      )[0]?.n,
    )
  return {
    status: await count('workflow_status'),
    input: await count('workflow_input'),
    output: await count('workflow_output'),
    steps: await count('operation_outputs'),
  }
}

const stored = async (ids: readonly string[]): Promise<Left> => {
  const left = await leftOf(ids)
  if (left.status !== ids.length) {
    throw new Error(`expected ${ids.length} stored workflows, found ${left.status}`)
  }
  return left
}

async function bump(ids: readonly string[]) {
  await withClient(adminFor(clone), (c) =>
    c.query(
      'update dbos.workflow_status set created_at = $2, updated_at = $2 where workflow_uuid = any($1::text[])',
      [ids, Date.now()],
    ),
  )
}

async function finishedWorkflowOf(application: string, name: string): Promise<string> {
  const rows = await query<{ workflow_uuid: string }>(
    adminFor(clone),
    `select workflow_uuid from dbos.workflow_status
      where application_name = $1 and status = 'SUCCESS' and name = $2
        and parent_workflow_id is null
        and not exists (select 1 from dbos.workflow_status c where c.parent_workflow_id = dbos.workflow_status.workflow_uuid)
      order by created_at desc limit 1`,
    [application, name],
  )
  const id = rows[0]?.workflow_uuid
  if (id === undefined) {
    throw new Error(`the ${application} fixture has no finished ${name} workflow without children`)
  }
  await bump([id])
  return id
}

async function parentOf(application: string, children: number): Promise<string> {
  const rows = await query<{ workflow_uuid: string }>(
    adminFor(clone),
    `select p.workflow_uuid
       from dbos.workflow_status p
       join dbos.workflow_status c on c.parent_workflow_id = p.workflow_uuid
      where p.application_name = $1 and p.name = 'parent_with_children' and p.status = 'SUCCESS'
        and p.parent_workflow_id is null
      group by p.workflow_uuid
     having count(*) = $2
      limit 1`,
    [application, children],
  )
  const id = rows[0]?.workflow_uuid
  if (id === undefined) {
    throw new Error(
      `the ${application} fixture has no parent_with_children with ${children} children`,
    )
  }
  await bump([id])
  return id
}

async function familyOf(parent: string): Promise<string[]> {
  const rows = await query<{ workflow_uuid: string }>(
    adminFor(clone),
    `with recursive tree(workflow_uuid) as (
       select $1::text
       union
       select c.workflow_uuid from dbos.workflow_status c join tree on c.parent_workflow_id = tree.workflow_uuid)
     select workflow_uuid from tree`,
    [parent],
  )
  return rows.map((r) => r.workflow_uuid)
}

async function signIn(page: Page, who: { username: string; password: string }) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('link', { name: 'Workflows' })).toBeVisible()
}

async function openDelete(page: Page, id: string) {
  await page.goto(`/workflows?workflow=${encodeURIComponent(id)}`)
  const selected = page.locator(pane)
  await expect(selected.locator('[data-selected-id]')).toHaveText(id)
  const remove = selected.locator('[data-action="delete"]')
  await expect(remove).toBeEnabled()
  await remove.click()
  const confirm = selected.locator('[data-confirm="delete"]')
  await expect(confirm).toBeVisible()
  return { selected, confirm }
}

async function activate(who: { username: string; password: string }) {
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  const signed = await signInApi(uiBase, who)
  const active = await api(signed, 'PUT', '/api/active-connection', { id: connectionId })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
  return signed
}

test.beforeAll(async () => {
  const id = test.info().project.name.replace(/^ui-supported-/, '')
  const found = stack.fixtures.find((f) => f.id === id)
  if (found === undefined) throw new Error(`the stack has no fixture ${id}`)
  fixture = found
  await withClient(stack.adminUrl, (c) =>
    c.query(`create database "${clone}" template "${fixture.frozenDatabase}"`),
  )
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  admin = await signInApi(uiBase, stack.uiAdmin)
  for (const [who, role] of [
    [viewerLogin, 'viewer'],
    [operatorLogin, 'operator'],
  ] as const) {
    const made = await api(admin, 'POST', '/api/users', { ...who, role })
    if (made.status !== 201) throw new Error(`the ${role} was not created: ${made.text}`)
  }
  const saved = await api(admin, 'POST', '/api/connections', {
    name: connectionName,
    readUrl: urlWithDatabase(fixture.frozenReadOnlyUrl, clone),
    writeUrl: urlWithDatabase(fixture.frozenWriteUrl, clone),
  })
  if (saved.status !== 201) throw new Error(`the connection was not saved: ${saved.text}`)
  connectionId = String(saved.json.id)
})

test.afterAll(async () => {
  if (connectionId !== '') await api(admin, 'DELETE', `/api/connections/${connectionId}`)
  await withClient(stack.adminUrl, (c) =>
    c.query(`drop database if exists "${clone}" with (force)`),
  )
})

test.describe('deleting a workflow from the detail pane', () => {
  test.describe.configure({ mode: 'serial' })
  test.use({ viewport: { width: 1440, height: 900 } })

  test.beforeEach(({ baseURL: _baseURL }, info) => {
    const oldSchema = fixture.schemaVersion < 126
    test.skip(
      oldSchema !== info.title.startsWith('on schema 125'),
      oldSchema
        ? 'actions need DBOS schema 126 or newer'
        : 'this check is for the schema 125 fixture',
    )
  })

  test('on schema 125 Delete says actions need schema 126 and the server refuses, audited', async ({
    page,
  }) => {
    const signed = await activate(stack.uiAdmin)
    const id = await finishedWorkflowOf(fixture.pythonApp.name, 'process_order')
    await signIn(page, stack.uiAdmin)
    await page.goto(`/workflows?workflow=${encodeURIComponent(id)}`)
    const selected = page.locator(pane)
    const reason = `Actions need DBOS schema 126 or newer; this database is at ${fixture.schemaVersion}. Reads still work.`
    await expect(selected.locator('[data-action="delete"]')).toBeDisabled()
    await expect(selected.locator('[data-reason="delete"]')).toHaveText(reason)
    const refused = await api(signed, 'POST', '/api/workflow-actions/delete', {
      id,
      expectedCount: 1,
      scope: 'unused',
    })
    expect(refused.status).toBe(409)
    expect(refused.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    expect((await leftOf([id])).status).toBe(1)
    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['refused'])
    expect(entries[0]).toMatchObject({ action: 'delete', message: reason })
  })

  for (const [label, application] of [
    ['Python', 'pythonApp'],
    ['TypeScript', 'typescriptApp'],
  ] as const) {
    test(`deletes a finished workflow of the ${label} fixture after a permanent-deletion confirmation of exactly one`, async ({
      page,
    }) => {
      await activate(stack.uiAdmin)
      const id = await finishedWorkflowOf(fixture[application].name, 'process_order')
      const before = await stored([id])
      expect(before.input).toBe(1)
      expect(before.output).toBe(1)
      expect(before.steps).toBeGreaterThan(0)
      await addNotification(id)
      const related = await relatedOf([id])
      expect(related.events).toBeGreaterThan(0)
      expect(related.history).toBeGreaterThan(0)
      expect(related.streams).toBeGreaterThan(0)
      expect(related.notifications).toBe(1)
      await signIn(page, stack.uiAdmin)
      await page.goto('/workflows')
      await expect(page.locator(cardOf(id))).toBeVisible()

      const { confirm } = await openDelete(page, id)
      await expect(confirm.locator('[data-delete-permanent]')).toContainText(
        'Deletion is permanent',
      )
      await expect(confirm.locator('[data-affected]')).toHaveAttribute('data-affected', '1')
      await expect(confirm.getByLabel('Also delete its child workflows')).not.toBeChecked()
      await confirm.getByRole('button', { name: 'Confirm: permanently delete 1 workflow' }).click()

      await expect(page.locator('[data-pane="missing"]')).toContainText('no longer exists')
      await expect(page.locator('[data-pane="missing"] [data-action-done]')).toContainText(
        'Deleted 1 workflow.',
      )
      expect(await leftOf([id])).toEqual({ status: 0, input: 0, output: 0, steps: 0 })
      expect(await relatedOf([id])).toEqual({
        events: 0,
        history: 0,
        streams: 0,
        notifications: 0,
      })
      await page.goto('/workflows')
      await expect(page.locator('[data-workflow-id]').first()).toBeVisible()
      await expect(page.locator(cardOf(id))).toHaveCount(0)

      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      const adminId = await userIdOf(stack.uiAdmin.username)
      expect(adminId).toBeDefined()
      expect(entries.map((e) => e.actor_id)).toEqual([adminId, adminId])
      expect(entries[1]).toMatchObject({
        actor: stack.uiAdmin.username,
        actor_role: 'admin',
        action: 'delete',
        connection_name: connectionName,
        target_ids: [id],
      })
      expect(entries[1]?.parameters).toMatchObject({
        deleteChildren: false,
        expectedCount: 1,
        affected: 1,
      })
    })

    test(`counts and deletes the children of a ${label} parent, all rows gone by a query`, async ({
      page,
    }) => {
      await activate(stack.uiAdmin)
      const parent = await parentOf(fixture[application].name, 5)
      const family = await familyOf(parent)
      expect(family).toHaveLength(6)
      await bump(family)
      await stored(family)
      await signIn(page, stack.uiAdmin)
      const { confirm } = await openDelete(page, parent)
      await expect(confirm.locator('[data-affected]')).toHaveAttribute('data-affected', '1')
      await confirm.getByLabel('Also delete its child workflows').check()
      await expect(confirm.locator('[data-affected]')).toHaveAttribute('data-affected', '6')
      await expect(confirm.locator('[data-delete-permanent]')).toContainText(
        'Deletion is permanent',
      )
      await confirm.getByRole('button', { name: 'Confirm: permanently delete 6 workflows' }).click()
      await expect(page.locator('[data-pane="missing"]')).toContainText('no longer exists')
      await expect(page.locator('[data-pane="missing"] [data-action-done]')).toContainText(
        'Deleted 6 workflows.',
      )
      expect(await leftOf(family)).toEqual({ status: 0, input: 0, output: 0, steps: 0 })
      const entries = await auditFor(parent)
      expect(entries.at(-1)?.outcome).toBe('succeeded')
      expect(entries.at(-1)?.target_ids.sort()).toEqual([...family].sort())
      expect(entries.at(-1)?.parameters).toMatchObject({ deleteChildren: true, affected: 6 })
    })

    test(`leaves the children of a ${label} parent when the option is not chosen`, async ({
      page,
    }) => {
      await activate(stack.uiAdmin)
      const parent = await parentOf(fixture[application].name, 3)
      const family = await familyOf(parent)
      const children = family.filter((id) => id !== parent)
      await bump([parent])
      await signIn(page, stack.uiAdmin)
      const { confirm } = await openDelete(page, parent)
      await expect(confirm.locator('[data-affected]')).toHaveAttribute('data-affected', '1')
      await confirm.getByRole('button', { name: 'Confirm: permanently delete 1 workflow' }).click()
      await expect(page.locator('[data-pane="missing"]')).toContainText('no longer exists')
      expect((await leftOf([parent])).status).toBe(0)
      expect((await leftOf(children)).status).toBe(children.length)
    })

    test(`states the exact count of a ${label} tree of 300 children, children included, and leaves it when not confirmed`, async ({
      page,
    }) => {
      await activate(stack.uiAdmin)
      const parent = await parentOf(fixture[application].name, 300)
      const family = await familyOf(parent)
      expect(family).toHaveLength(301)
      await signIn(page, stack.uiAdmin)
      const { confirm } = await openDelete(page, parent)
      await confirm.getByLabel('Also delete its child workflows').check()
      await expect(confirm.locator('[data-affected]')).toHaveAttribute('data-affected', '301')
      await confirm.getByRole('button', { name: 'Do not delete' }).click()
      await expect(confirm).toHaveCount(0)
      expect((await leftOf(family)).status).toBe(301)
    })
  }

  test('shows an operator Delete disabled with the reason, and the server refuses a direct request', async ({
    page,
  }) => {
    const signed = await activate(operatorLogin)
    const id = await finishedWorkflowOf(fixture.pythonApp.name, 'process_order')
    await signIn(page, operatorLogin)
    await page.goto(`/workflows?workflow=${encodeURIComponent(id)}`)
    const selected = page.locator(pane)
    await expect(selected.locator('[data-action="delete"]')).toBeDisabled()
    await expect(selected.locator('[data-reason="delete"]')).toContainText(
      'Delete needs the admin role; you are signed in as operator.',
    )
    const refused = await api(signed, 'POST', '/api/workflow-actions/delete', {
      id,
      expectedCount: 1,
      scope: 'unused',
    })
    expect(refused.status).toBe(403)
    expect((await leftOf([id])).status).toBe(1)
    const entries = await auditFor(id)
    expect(entries.at(-1)).toMatchObject({
      actor: operatorLogin.username,
      actor_role: 'operator',
      action: 'delete',
      outcome: 'refused',
    })
  })

  test('refuses a viewer on a direct request, the count included, and deletes nothing', async () => {
    const signed = await activate(viewerLogin)
    const id = await finishedWorkflowOf(fixture.pythonApp.name, 'process_order')
    const scope = await api(
      signed,
      'GET',
      `/api/workflow-actions/delete-scope?id=${encodeURIComponent(id)}`,
    )
    expect(scope.status).toBe(403)
    const refused = await api(signed, 'POST', '/api/workflow-actions/delete', {
      id,
      expectedCount: 1,
      scope: 'unused',
    })
    expect(refused.status).toBe(403)
    expect((await leftOf([id])).status).toBe(1)
    expect((await auditFor(id)).at(-1)).toMatchObject({
      actor: viewerLogin.username,
      actor_role: 'viewer',
      action: 'delete',
      outcome: 'refused',
    })
  })

  test('shows the person the error when the database rejects the delete, keeps every row and audits the failure', async ({
    page,
  }) => {
    await activate(stack.uiAdmin)
    const id = await finishedWorkflowOf(fixture.typescriptApp.name, 'process_order')
    const before = await stored([id])
    await withClient(adminFor(clone), (c) =>
      c.query(`revoke delete on dbos.workflow_status from ${writeRole()}`),
    )
    try {
      await signIn(page, stack.uiAdmin)
      const { selected, confirm } = await openDelete(page, id)
      await confirm.getByRole('button', { name: 'Confirm: permanently delete 1 workflow' }).click()
      await expect(confirm.locator('[data-action-error]')).toContainText(
        'not allowed to change the DBOS database',
      )
      await expect(selected.locator('[data-status]').first()).toHaveText(/SUCCESS/)
      expect(await leftOf([id])).toEqual(before)
      const entries = await auditFor(id)
      expect(entries.at(-1)).toMatchObject({ outcome: 'failed', action: 'delete' })
      expect(entries.at(-1)?.message).toContain('not allowed to change the DBOS database')
    } finally {
      await withClient(adminFor(clone), (c) =>
        c.query(`grant delete on dbos.workflow_status to ${writeRole()}`),
      )
    }
  })

  test('refuses a stale confirmation instead of deleting more than the person saw', async () => {
    const signed = await activate(stack.uiAdmin)
    const parent = `stale-parent-${tag}`
    const kid = `stale-kid-${tag}`
    const late = `late-kid-${tag}`
    const insert = (id: string, parentId: string | null) =>
      withClient(adminFor(clone), (c) =>
        c.query(
          `insert into dbos.workflow_status
             (workflow_uuid, status, name, created_at, updated_at, parent_workflow_id)
           values ($1, 'SUCCESS', 'stale_case', $2, $2, $3)`,
          [id, Date.now(), parentId],
        ),
      )
    await insert(parent, null)
    await insert(kid, parent)
    const seen = await api(
      signed,
      'GET',
      `/api/workflow-actions/delete-scope?id=${encodeURIComponent(parent)}&children=1`,
    )
    expect(seen.json.affected).toBe(2)
    await insert(late, parent)
    const refused = await api(signed, 'POST', '/api/workflow-actions/delete', {
      id: parent,
      deleteChildren: true,
      expectedCount: 2,
      scope: String(seen.json.scope),
    })
    expect(refused.status).toBe(409)
    expect(refused.json).toMatchObject({ error: 'count_changed', affected: 3 })
    expect((await leftOf([parent, kid, late])).status).toBe(3)
    expect((await auditFor(parent)).at(-1)).toMatchObject({ outcome: 'refused' })
  })
})

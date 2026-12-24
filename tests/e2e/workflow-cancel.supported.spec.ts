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
const clone = `wfc_${tag}`
const connectionName = `workflow-cancel-${tag}`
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
    `select actor, actor_role, action, connection_name, target_ids, parameters, outcome, message
       from audit_log where $1 = any(target_ids) order by id`,
    [id],
  )

const statusOf = async (id: string) =>
  (
    await query<{ status: string }>(
      adminFor(clone),
      'select status from dbos.workflow_status where workflow_uuid = $1',
      [id],
    )
  )[0]?.status

async function pendingWorkflowOf(application: string, name: string): Promise<string> {
  const rows = await query<{ workflow_uuid: string }>(
    adminFor(clone),
    `select workflow_uuid from dbos.workflow_status
      where application_name = $1 and status = 'PENDING' and name = $2
      order by created_at desc limit 1`,
    [application, name],
  )
  const id = rows[0]?.workflow_uuid
  if (id === undefined)
    throw new Error(`the ${application} fixture has no pending ${name} workflow`)
  await withClient(adminFor(clone), (c) =>
    c.query(
      'update dbos.workflow_status set created_at = $2, updated_at = $2 where workflow_uuid = $1',
      [id, Date.now()],
    ),
  )
  return id
}

async function signIn(page: Page, who: { username: string; password: string }) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('link', { name: 'Workflows' })).toBeVisible()
}

async function cancelThroughThePane(page: Page, id: string, option: 'children' | 'alone') {
  await page.goto(`/workflows?workflow=${id}`)
  const selected = page.locator(pane)
  await expect(selected.locator('[data-selected-id]')).toHaveText(id)
  const cancel = selected.locator('[data-action="cancel"]')
  await expect(cancel).toBeEnabled()
  await cancel.click()
  const confirm = selected.locator('[data-confirm="cancel"]')
  await expect(confirm).toBeVisible()
  if (option === 'children') {
    await confirm.getByLabel('Also cancel its child workflows').check()
  }
  return { selected, confirm }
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

async function activate(who: { username: string; password: string }) {
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  const signed = await signInApi(uiBase, who)
  const active = await api(signed, 'PUT', '/api/active-connection', { id: connectionId })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
  return signed
}

test.describe('canceling a workflow from the detail pane', () => {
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

  test('on schema 125 every control says actions need schema 126 and the server refuses, audited', async ({
    page,
  }) => {
    const signed = await activate(operatorLogin)
    const id = await pendingWorkflowOf(fixture.pythonApp.name, 'waits_for_message')
    await signIn(page, operatorLogin)
    await page.goto(`/workflows?workflow=${id}`)
    const selected = page.locator(pane)
    const reason = `Actions need DBOS schema 126 or newer; this database is at ${fixture.schemaVersion}. Reads still work.`
    for (const action of ['cancel', 'resume', 'fork', 'rewind', 'delete']) {
      await expect(selected.locator(`[data-action="${action}"]`)).toBeDisabled()
      await expect(selected.locator(`[data-reason="${action}"]`)).toHaveText(
        action === 'delete'
          ? 'Delete needs the admin role; you are signed in as operator.'
          : reason,
      )
    }
    const refused = await api(signed, 'POST', '/api/workflow-actions/cancel', {
      id,
      expectedCount: 1,
      scope: 'unused',
    })
    expect(refused.status).toBe(409)
    expect(refused.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    expect(await statusOf(id)).toBe('PENDING')
    const entries = await auditFor(id)
    expect(entries.map((e) => e.outcome)).toEqual(['refused'])
    expect(entries[0]?.message).toBe(reason)
  })

  for (const [label, application] of [
    ['Python', 'pythonApp'],
    ['TypeScript', 'typescriptApp'],
  ] as const) {
    test(`cancels a pending workflow of the ${label} fixture after confirming exactly one`, async ({
      page,
    }) => {
      await activate(operatorLogin)
      const id = await pendingWorkflowOf(fixture[application].name, 'sleeps_for_a_day')
      await signIn(page, operatorLogin)
      await page.goto('/workflows')
      await expect(page.locator(cardOf(id))).toContainText(/PENDING/)
      await page.locator(cardOf(id)).click()
      const selected = page.locator(pane)
      await expect(selected.locator('[data-status]').first()).toHaveText(/PENDING/)

      await selected.locator('[data-action="cancel"]').click()
      const confirm = selected.locator('[data-confirm="cancel"]')
      await expect(confirm.locator('[data-affected]')).toHaveAttribute('data-affected', '1')
      await expect(confirm).toContainText('1 workflow')
      await expect(confirm.getByLabel('Also cancel its child workflows')).not.toBeChecked()
      await confirm.getByRole('button', { name: 'Confirm: cancel 1 workflow' }).click()

      await expect(selected.locator('[data-action-done]')).toContainText('Canceled 1 workflow')
      await expect(selected.locator('[data-status]').first()).toHaveText(/CANCELLED/)
      await expect(page.locator(cardOf(id)).locator('[data-status]')).toHaveText(/CANCELLED/)
      expect(await statusOf(id)).toBe('CANCELLED')
      await expect(selected.locator('[data-action="cancel"]')).toBeDisabled()
      await expect(selected.locator('[data-reason="cancel"]')).toContainText('CANCELLED')

      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      expect(entries[1]).toMatchObject({
        actor: operatorLogin.username,
        actor_role: 'operator',
        action: 'cancel',
        connection_name: connectionName,
        target_ids: [id],
      })
      expect(entries[1]?.parameters).toMatchObject({ cancelChildren: false, expectedCount: 1 })
    })
  }

  test('offers to cancel children and states the count that includes them', async ({ page }) => {
    await activate(operatorLogin)
    const parent = await pendingWorkflowOf(fixture.pythonApp.name, 'waits_for_message')
    const children = [`kid-a-${tag}`, `kid-b-${tag}`]
    await withClient(adminFor(clone), async (c) => {
      for (const child of children) {
        await c.query(
          `insert into dbos.workflow_status
             (workflow_uuid, status, name, created_at, updated_at, parent_workflow_id, application_name)
           values ($1, 'PENDING', 'kid', $2, $2, $3, $4)`,
          [child, Date.now(), parent, fixture.pythonApp.name],
        )
      }
    })
    await signIn(page, operatorLogin)
    const { selected, confirm } = await cancelThroughThePane(page, parent, 'children')
    await expect(confirm.locator('[data-affected]')).toHaveAttribute('data-affected', '3')
    await confirm.getByRole('button', { name: 'Confirm: cancel 3 workflows' }).click()
    await expect(selected.locator('[data-action-done]')).toContainText('Canceled 3 workflows')
    for (const id of [parent, ...children]) expect(await statusOf(id)).toBe('CANCELLED')
    const entries = await auditFor(parent)
    expect(entries.at(-1)?.target_ids.sort()).toEqual([parent, ...children].sort())
  })

  test('shows a viewer every control disabled with the reason, and the server refuses a direct request', async ({
    page,
  }) => {
    const signed = await activate(viewerLogin)
    const id = await pendingWorkflowOf(fixture.typescriptApp.name, 'waits_for_message')
    await signIn(page, viewerLogin)
    await page.goto(`/workflows?workflow=${id}`)
    const selected = page.locator(pane)
    for (const action of ['cancel', 'resume', 'fork', 'rewind', 'delete']) {
      await expect(selected.locator(`[data-action="${action}"]`)).toBeDisabled()
      await expect(selected.locator(`[data-reason="${action}"]`)).toContainText('role')
    }
    const refused = await api(signed, 'POST', '/api/workflow-actions/cancel', {
      id,
      expectedCount: 1,
      scope: 'unused',
    })
    expect(refused.status).toBe(403)
    expect(await statusOf(id)).toBe('PENDING')
    const entries = await auditFor(id)
    expect(entries.at(-1)).toMatchObject({
      actor: viewerLogin.username,
      actor_role: 'viewer',
      outcome: 'refused',
    })
  })

  test('shows the person the error when the database rejects the write, and still audits it', async ({
    page,
  }) => {
    await activate(operatorLogin)
    const id = await pendingWorkflowOf(fixture.typescriptApp.name, 'waits_for_message')
    await withClient(adminFor(clone), (c) =>
      c.query(`revoke update on dbos.workflow_status from ${writeRole()}`),
    )
    try {
      await signIn(page, operatorLogin)
      const { selected, confirm } = await cancelThroughThePane(page, id, 'alone')
      await confirm.getByRole('button', { name: 'Confirm: cancel 1 workflow' }).click()
      await expect(confirm.locator('[data-action-error]')).toContainText(
        'not allowed to change the DBOS database',
      )
      await expect(selected.locator('[data-status]').first()).toHaveText(/PENDING/)
      expect(await statusOf(id)).toBe('PENDING')
      const entries = await auditFor(id)
      expect(entries.at(-1)).toMatchObject({ outcome: 'failed', actor: operatorLogin.username })
      expect(entries.at(-1)?.message).toContain('not allowed to change the DBOS database')
    } finally {
      await withClient(adminFor(clone), (c) =>
        c.query(`grant update on dbos.workflow_status to ${writeRole()}`),
      )
    }
  })

  test('refuses a stale confirmation instead of canceling more than the person saw', async () => {
    const signed = await activate(operatorLogin)
    const parent = await pendingWorkflowOf(fixture.typescriptApp.name, 'waits_for_message')
    const seen = await api(
      signed,
      'GET',
      `/api/workflow-actions/cancel-scope?id=${encodeURIComponent(parent)}`,
    )
    await withClient(adminFor(clone), (c) =>
      c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, created_at, updated_at, parent_workflow_id)
         values ($1, 'PENDING', 'kid', $2, $2, $3)`,
        [`late-kid-${tag}`, Date.now(), parent],
      ),
    )
    const refused = await api(signed, 'POST', '/api/workflow-actions/cancel', {
      id: parent,
      cancelChildren: true,
      expectedCount: 1,
      scope: String(seen.json.scope),
    })
    expect(refused.status).toBe(409)
    expect(refused.json).toMatchObject({ error: 'count_changed', affected: 2 })
    expect(await statusOf(parent)).toBe('PENDING')
    expect(await statusOf(`late-kid-${tag}`)).toBe('PENDING')
    expect((await auditFor(parent)).at(-1)).toMatchObject({ outcome: 'refused' })
  })
})

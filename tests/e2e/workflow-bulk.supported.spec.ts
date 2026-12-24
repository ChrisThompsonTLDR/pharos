import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import pg from 'pg'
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
const clone = `wfb_${tag}`
const connectionName = `workflow-bulk-${tag}`
const operatorLogin = { username: `operator-${tag}`, password: `operator-password-${tag}` }
const configuredCap = 300

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

async function seed(name: string, status: string, count: number, offset = 0): Promise<string[]> {
  const ids = Array.from(
    { length: count },
    (_, i) => `${name}-${String(offset + i).padStart(4, '0')}`,
  )
  const now = Date.now()
  await withClient(adminFor(clone), async (c) => {
    for (const [i, id] of ids.entries()) {
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, created_at, updated_at, application_name)
         values ($1, $2, $3, $4, $4, $5)`,
        [id, status, name, now - 1_000 - offset - i, fixture.pythonApp.name],
      )
    }
  })
  return ids
}

async function statusesOf(name: string): Promise<Record<string, number>> {
  const rows = await query<{ status: string; n: string }>(
    adminFor(clone),
    'select status, count(*) as n from dbos.workflow_status where name = $1 group by status',
    [name],
  )
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]))
}

type Audit = {
  id: string
  parent_entry_id: string | null
  action: string
  outcome: string
  actor: string
  message: string | null
  target_ids: string[]
  parameters: Record<string, unknown>
}

const auditOfRun = (runId: string) =>
  query<Audit>(
    fixture.storeUrl,
    `select id::text, parent_entry_id::text, action, outcome, actor, message, target_ids, parameters
       from audit_log where parameters->>'runId' = $1 order by audit_log.id`,
    [runId],
  )

async function signIn(page: Page, who: { username: string; password: string }) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('link', { name: 'Workflows' })).toBeVisible()
}

async function activate(who: { username: string; password: string }) {
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  const signed = await signInApi(uiBase, who)
  const active = await api(signed, 'PUT', '/api/active-connection', { id: connectionId })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
  return signed
}

async function openList(page: Page, name: string) {
  await page.goto(`/workflows?name=${encodeURIComponent(name)}`)
  await expect(page.locator('[data-workflow-id]').first()).toBeVisible()
}

async function selectEveryMatch(page: Page) {
  await page.locator('[data-select-loaded]').check()
  await page.locator('[data-select-matching]').click()
  await expect(page.locator('[data-selection-summary]')).toHaveText(
    'Every workflow matching the current filters is selected',
  )
}

async function runIdOf(page: Page): Promise<string> {
  const run = page.locator('[data-bulk-run]')
  await expect(run).toBeVisible()
  const id = await run.getAttribute('data-bulk-run')
  if (id === null) throw new Error('the run panel has no run id')
  return id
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
  const made = await api(admin, 'POST', '/api/users', { ...operatorLogin, role: 'operator' })
  if (made.status !== 201) throw new Error(`the operator was not created: ${made.text}`)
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

test.describe('bulk actions on the workflow list', () => {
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

  test('on schema 125 the bulk controls say actions need schema 126 and the server refuses, audited', async ({
    page,
  }) => {
    const signed = await activate(stack.uiAdmin)
    const name = `bulk-old-${tag}`
    const ids = await seed(name, 'PENDING', 2)
    await signIn(page, stack.uiAdmin)
    await openList(page, name)
    const reason = `Actions need DBOS schema 126 or newer; this database is at ${fixture.schemaVersion}. Reads still work.`
    await expect(page.locator(`[data-select-workflow="${ids[0]}"]`)).toBeDisabled()
    for (const action of ['cancel', 'resume', 'delete']) {
      await expect(page.locator(`[data-bulk-action="${action}"]`)).toBeDisabled()
      await expect(page.locator(`[data-bulk-reason="${action}"]`)).toHaveText(reason)
    }
    const refused = await api(signed, 'POST', '/api/bulk-actions/cancel/scope', {
      selection: { kind: 'ids', ids },
    })
    expect(refused.status).toBe(409)
    expect(refused.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    const entries = await query<{ outcome: string; action: string }>(
      fixture.storeUrl,
      `select outcome, action from audit_log where action = 'bulk-cancel' and message = $1`,
      [reason],
    )
    expect(entries).toEqual([{ outcome: 'refused', action: 'bulk-cancel' }])
    expect(await statusesOf(name)).toEqual({ PENDING: 2 })
  })

  test('cancels a filtered set: exact count, skipped listed, typed count, audit chain intact', async ({
    page,
  }) => {
    await activate(stack.uiAdmin)
    const name = `bulk-cancel-${tag}`
    const pending = await seed(name, 'PENDING', 12)
    const finished = await seed(name, 'SUCCESS', 3, 12)
    const other = await seed(`bulk-other-${tag}`, 'PENDING', 4)
    await signIn(page, stack.uiAdmin)
    await openList(page, name)
    await expect(page.locator(`[data-workflow-id="${other[0]}"]`)).toHaveCount(0)
    await selectEveryMatch(page)
    await page.locator('[data-bulk-action="cancel"]').click()
    const confirm = page.locator('[data-confirm="bulk-cancel"]')
    await expect(confirm.locator('[data-bulk-applicable]')).toHaveAttribute(
      'data-bulk-applicable',
      '12',
    )
    await expect(confirm.locator('[data-bulk-skipped]')).toHaveAttribute('data-bulk-skipped', '3')
    await expect(confirm.locator('[data-bulk-skipped]')).toContainText(
      '3 workflows will be skipped because cancel does not apply to their state',
    )
    const go = confirm.locator('[data-confirm-action="bulk-cancel"]')
    await expect(go).toBeDisabled()
    await confirm.locator('[data-typed-count]').fill('11')
    await expect(go).toBeDisabled()
    await confirm.locator('[data-typed-count]').fill('12')
    await expect(go).toBeEnabled()
    await go.click()

    const run = page.locator('[data-bulk-run]')
    await expect(run).toHaveAttribute('data-run-state', 'completed')
    await expect(run.locator('[data-run-done]')).toHaveText('12')
    await expect(run.locator('[data-run-remaining]')).toHaveText('0')
    await expect(run.locator('[data-run-failed]')).toHaveText('0')
    await expect(run.locator('[data-run-skipped]')).toHaveText('3')
    for (const id of finished) {
      await expect(run.locator(`[data-bulk-list="skipped"] [data-bulk-row="${id}"]`)).toBeVisible()
    }
    expect(await statusesOf(name)).toEqual({ CANCELLED: 12, SUCCESS: 3 })
    expect(await statusesOf(`bulk-other-${tag}`)).toEqual({ PENDING: 4 })

    const entries = await auditOfRun(await runIdOf(page))
    const summaries = entries.filter(
      (e) => e.parent_entry_id === null && e.action === 'bulk-cancel',
    )
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toMatchObject({ action: 'bulk-cancel', outcome: 'attempted' })
    const details = entries.filter((e) => e.parent_entry_id === summaries[0]?.id)
    expect(details).toHaveLength(15)
    expect(details.filter((e) => e.outcome === 'succeeded').map((e) => e.target_ids[0])).toEqual(
      pending,
    )
    expect(details.filter((e) => e.outcome === 'skipped').map((e) => e.target_ids[0])).toEqual(
      finished,
    )
    const chain = await api(admin, 'GET', '/api/audit/chain')
    expect(chain.json).toMatchObject({ state: 'intact' })
  })

  test('resumes the rows chosen one by one, with no typed count, and keeps the result after a reload', async ({
    page,
  }) => {
    await activate(stack.uiAdmin)
    const name = `bulk-resume-${tag}`
    const ids = await seed(name, 'CANCELLED', 5)
    await signIn(page, stack.uiAdmin)
    await openList(page, name)
    for (const id of ids.slice(0, 3)) await page.locator(`[data-select-workflow="${id}"]`).check()
    await expect(page.locator('[data-selection-summary]')).toHaveText('3 workflows selected')
    await page.locator('[data-bulk-action="resume"]').click()
    const confirm = page.locator('[data-confirm="bulk-resume"]')
    await expect(confirm.locator('[data-bulk-applicable]')).toHaveAttribute(
      'data-bulk-applicable',
      '3',
    )
    await expect(confirm.locator('[data-typed-count]')).toHaveCount(0)
    await confirm.locator('[data-confirm-action="bulk-resume"]').click()
    const run = page.locator('[data-bulk-run]')
    await expect(run).toHaveAttribute('data-run-state', 'completed')
    const runId = await runIdOf(page)
    const after = await statusesOf(name)
    expect(after.CANCELLED).toBe(2)
    expect(Object.values(after).reduce((a, b) => a + b, 0)).toBe(5)

    await page.reload()
    await expect(page.locator('[data-bulk-run]')).toHaveAttribute('data-bulk-run', runId)
    await expect(page.locator('[data-bulk-run] [data-run-done]')).toHaveText('3')
    const entries = await auditOfRun(runId)
    const summary = entries.find((e) => e.action === 'bulk-resume')
    const details = entries.filter((e) => e.parent_entry_id === summary?.id)
    expect(details).toHaveLength(3)
    expect(details.every((e) => e.action === 'resume' && e.outcome === 'succeeded')).toBe(true)
    const closing = entries.filter((e) => e.action === 'bulk-resume-finished')
    expect(closing).toHaveLength(1)
    expect(closing[0]).toMatchObject({ outcome: 'succeeded', parent_entry_id: null })
    expect(closing[0]?.parameters).toMatchObject({
      summaryEntry: summary?.id,
      state: 'completed',
      succeeded: 3,
      failed: 0,
    })
  })

  test('deletes as an admin after typing the count, and gives an operator the role as the reason', async ({
    page,
  }) => {
    const signed = await activate(operatorLogin)
    const name = `bulk-delete-${tag}`
    const ids = await seed(name, 'SUCCESS', 4)
    const refused = await api(signed, 'POST', '/api/bulk-actions/delete/scope', {
      selection: { kind: 'ids', ids },
    })
    expect(refused.status).toBe(403)
    const audited = await query<{ outcome: string; actor: string }>(
      fixture.storeUrl,
      `select outcome, actor from audit_log where action = 'bulk-delete' and actor = $1`,
      [operatorLogin.username],
    )
    expect(audited.map((e) => e.outcome)).toContain('refused')
    expect(await statusesOf(name)).toEqual({ SUCCESS: 4 })

    await signIn(page, operatorLogin)
    await openList(page, name)
    await page.locator('[data-select-loaded]').check()
    await expect(page.locator('[data-bulk-action="delete"]')).toBeDisabled()
    await expect(page.locator('[data-bulk-reason="delete"]')).toHaveText(
      'Bulk delete needs the admin role; you are signed in as operator.',
    )

    await activate(stack.uiAdmin)
    await page.context().clearCookies()
    await signIn(page, stack.uiAdmin)
    await openList(page, name)
    await page.locator('[data-select-loaded]').check()
    await page.locator('[data-bulk-action="delete"]').click()
    const confirm = page.locator('[data-confirm="bulk-delete"]')
    await expect(confirm.locator('[data-delete-permanent]')).toContainText('Deletion is permanent')
    const go = confirm.locator('[data-confirm-action="bulk-delete"]')
    await confirm.locator('[data-typed-count]').fill('3')
    await expect(go).toBeDisabled()
    await confirm.locator('[data-typed-count]').fill('4')
    await go.click()
    await expect(page.locator('[data-bulk-run]')).toHaveAttribute('data-run-state', 'completed')
    expect(await statusesOf(name)).toEqual({})
    const entries = await auditOfRun(await runIdOf(page))
    expect(entries.filter((e) => e.action === 'delete' && e.outcome === 'succeeded')).toHaveLength(
      4,
    )
  })

  test('refuses a selection above the configured cap and never truncates it', async ({ page }) => {
    const signed = await activate(stack.uiAdmin)
    const name = `bulk-cap-${tag}`
    const count = configuredCap + 5
    const ids = await seed(name, 'PENDING', count)
    await signIn(page, stack.uiAdmin)
    await openList(page, name)
    await selectEveryMatch(page)
    await page.locator('[data-bulk-action="cancel"]').click()
    const confirm = page.locator('[data-confirm="bulk-cancel"]')
    await expect(confirm.locator('[data-action-error]')).toContainText(
      `More than ${configuredCap} workflows are selected`,
    )
    await expect(confirm.locator('[data-action-error]')).toContainText('narrow the filter')
    await expect(confirm.locator('[data-confirm-action="bulk-cancel"]')).toBeDisabled()
    const direct = await api(signed, 'POST', '/api/bulk-actions/cancel/scope', {
      selection: { kind: 'ids', ids },
    })
    expect(direct.status).toBe(422)
    expect(direct.json).toMatchObject({ error: 'too_many' })
    expect(await statusesOf(name)).toEqual({ PENDING: count })
  })

  test('stops a run midway before its next call, reports the rest as not run and survives a reload', async ({
    page,
  }) => {
    await activate(stack.uiAdmin)
    const name = `bulk-stop-${tag}`
    const ids = await seed(name, 'PENDING', 250)
    const locked = ids[150] as string
    // The held row lock must be released within the client's lock_timeout, PHAROS_STATEMENT_TIMEOUT_SECONDS (10 s by default).
    const holder = new pg.Client({ connectionString: adminFor(clone) })
    await holder.connect()
    try {
      await holder.query('begin')
      await holder.query('select 1 from dbos.workflow_status where workflow_uuid = $1 for update', [
        locked,
      ])
      await signIn(page, stack.uiAdmin)
      await openList(page, name)
      await selectEveryMatch(page)
      await page.locator('[data-bulk-action="cancel"]').click()
      const confirm = page.locator('[data-confirm="bulk-cancel"]')
      await expect(confirm.locator('[data-bulk-applicable]')).toHaveAttribute(
        'data-bulk-applicable',
        '250',
      )
      await confirm.locator('[data-typed-count]').fill('250')
      await confirm.locator('[data-confirm-action="bulk-cancel"]').click()

      const run = page.locator('[data-bulk-run]')
      await expect(run.locator('[data-run-done]')).toHaveText('100')
      await expect(run).toHaveAttribute('data-run-state', 'running')
      await expect(run.locator('[data-run-in-flight]')).toHaveAttribute('data-run-in-flight', '100')
      await expect(run.locator('[data-run-remaining]')).toHaveText('150')
      const runId = await runIdOf(page)

      await page.locator('[data-run-stop]').click()
      await expect(page.locator('[data-run-stop]')).toBeDisabled()
      await holder.query('rollback')

      await expect(page.locator('[data-bulk-run]')).toHaveAttribute('data-run-state', 'canceled')
      await expect(page.locator('[data-run-done]')).toHaveText('151')
      await expect(page.locator('[data-run-remaining]')).toHaveText('99')
      await expect(page.locator('[data-run-failed]')).toHaveText('0')
      await expect(page.locator('[data-run-canceled]')).toContainText('99 workflows did not run')
      expect(await statusesOf(name)).toEqual({ CANCELLED: 151, PENDING: 99 })

      await page.reload()
      await expect(page.locator('[data-bulk-run]')).toHaveAttribute('data-bulk-run', runId)
      await expect(page.locator('[data-bulk-run]')).toHaveAttribute('data-run-state', 'canceled')
      await expect(page.locator('[data-bulk-run] [data-run-done]')).toHaveText('151')

      const entries = await auditOfRun(runId)
      const details = entries.filter((e) => e.parent_entry_id !== null)
      expect(details).toHaveLength(250)
      const closing = entries.filter((e) => e.action === 'bulk-cancel-finished')
      expect(closing).toHaveLength(1)
      expect(closing[0]).toMatchObject({ outcome: 'succeeded', parent_entry_id: null })
      expect(closing[0]?.parameters).toMatchObject({
        state: 'canceled',
        succeeded: 151,
        notRun: 99,
      })
      const notRun = details.filter((e) => e.outcome === 'skipped')
      expect(notRun.map((e) => e.target_ids[0])).toEqual(ids.slice(151))
      expect(notRun[0]?.message).toContain('before this workflow was attempted')
      expect(details.filter((e) => e.outcome === 'succeeded')).toHaveLength(151)
      const stops = await query<{ outcome: string }>(
        fixture.storeUrl,
        `select outcome from audit_log where action = 'bulk-stop' and parameters->>'runId' = $1`,
        [runId],
      )
      expect(stops).toEqual([{ outcome: 'succeeded' }])
    } finally {
      await holder.end()
    }
  })
})

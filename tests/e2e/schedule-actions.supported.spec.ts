import { randomBytes, randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import {
  api,
  loadStack,
  pollStatus,
  query,
  type Signed,
  signInApi,
  urlWithDatabase,
} from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const connectionName = `schedule-actions-${tag}`
const operatorLogin = { username: `sched-operator-${tag}`, password: `operator-password-${tag}` }
const viewerLogin = { username: `sched-viewer-${tag}`, password: `viewer-password-${tag}` }

type Language = 'Python' | 'TypeScript'

const superjson = '{"json":{"audience":"ops"},"__dbos_serializer":"superjson"}'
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
const pythonReason = 'a Python application cannot run a schedule the TypeScript client writes'

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
const userIds = new Map<string, string>()
const seeded: string[] = []

const live = () => urlWithDatabase(stack.adminUrl, fixture.database)
const unique = (label: string) => `${label}-${tag}-${randomBytes(2).toString('hex')}`
const appOf = (language: Language) =>
  language === 'Python' ? fixture.pythonApp : fixture.typescriptApp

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

const auditFor = (name: string) =>
  query<Audit>(
    fixture.storeUrl,
    `select actor, actor_id::text as actor_id, actor_role, action, connection_name, target_ids, parameters, outcome, message
       from audit_log where $1 = any(target_ids) and action like 'schedule\\_%' order by id`,
    [name],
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
  application_name: string | null
  context: string
}

const storedOf = async (name: string): Promise<Stored | undefined> =>
  (
    await query<Stored>(
      live(),
      `select status, schedule, cron_timezone, queue_name, application_name, context
         from dbos.workflow_schedules where schedule_name = $1`,
      [name],
    )
  )[0]

type Run = {
  workflow_uuid: string
  status: string
  serialization: string | null
  name: string
  application_name: string | null
  executor_id: string | null
}

const runsOf = (name: string) =>
  query<Run>(
    live(),
    `select workflow_uuid, status, serialization, name, application_name, executor_id
       from dbos.workflow_status
      where schedule_name = $1 and (workflow_uuid like $2 or workflow_uuid like $3)
      order by workflow_uuid`,
    [name, `sched-${name}-trigger-%`, `sched-${name}-2026-01-%`],
  )

async function seed(
  name: string,
  language: Language,
  extra: { status?: string; cron?: string; timezone?: string | null } = {},
) {
  await query(
    live(),
    `insert into dbos.workflow_schedules
       (schedule_id, schedule_name, workflow_name, workflow_class_name, schedule, status, context, application_name, cron_timezone)
     values ($1, $1, 'nightly_report', '', $2, $3, $4, $5, $6)`,
    [
      name,
      extra.cron ?? '0 3 * * *',
      extra.status ?? 'ACTIVE',
      language === 'Python' ? pickled : superjson,
      appOf(language).name,
      extra.timezone === undefined ? 'UTC' : extra.timezone,
    ],
  )
  seeded.push(name)
}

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

const rowOf = (page: Page, name: string) => page.locator(`[data-schedule-name="${name}"]`)
const buttonOf = (page: Page, name: string, action: string) =>
  rowOf(page, name).locator(`[data-schedule-action="${action}"]`)

async function fastRefresh(page: Page) {
  await page.route('**/api/schedules', async (route) => {
    const response = await route.fetch({ url: route.request().url().replace('.localhost', '') })
    const body = await response.json()
    await route.fulfill({ response, json: { ...body, refreshSeconds: 2 } })
  })
}

async function openRowDialog(page: Page, name: string, action: string) {
  await page.goto('/schedules')
  await expect(rowOf(page, name)).toBeVisible()
  await buttonOf(page, name, action).click()
  return page.locator(`[data-confirm="${action}"]`)
}

async function readyConfirm(page: Page, action: string) {
  const confirm = page.locator(`[data-confirm="${action}"] [data-confirm-action="${action}"]`)
  await expect(confirm).toBeEnabled()
  return confirm
}

test.beforeAll(async () => {
  const id = test.info().project.name.replace(/^ui-supported-/, '')
  const found = stack.fixtures.find((f) => f.id === id)
  if (found === undefined) throw new Error(`the stack has no fixture ${id}`)
  fixture = found
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  admin = await signInApi(uiBase, stack.uiAdmin)
  for (const [who, role] of [
    [operatorLogin, 'operator'],
    [viewerLogin, 'viewer'],
  ] as const) {
    const made = await api(admin, 'POST', '/api/users', { ...who, role })
    if (made.status !== 201) throw new Error(`the ${role} was not created: ${made.text}`)
  }
  const ids = await query<{ username: string; id: string }>(
    fixture.storeUrl,
    'select username, id::text as id from users where username = any($1::text[])',
    [[operatorLogin.username, viewerLogin.username, stack.uiAdmin.username]],
  )
  for (const row of ids) userIds.set(row.username, row.id)
  const saved = await api(admin, 'POST', '/api/connections', {
    name: connectionName,
    readUrl: fixture.readOnlyUrl,
    writeUrl: fixture.writeUrl,
  })
  if (saved.status !== 201) throw new Error(`the connection was not saved: ${saved.text}`)
  connectionId = String(saved.json.id)
  await activate(stack.uiAdmin)
})

test.afterAll(async () => {
  for (const name of seeded) {
    await query(live(), 'delete from dbos.workflow_schedules where schedule_name = $1', [name])
  }
  if (connectionId !== '') await api(admin, 'DELETE', `/api/connections/${connectionId}`)
})

test.use({ viewport: { width: 1440, height: 900 } })

test.describe('on a schema 125 database', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(fixture.schemaVersion >= 126, 'this check is for the schema 125 fixture')
  })

  test('every schedule control is disabled with the schema as the reason, and the server refuses every action, audited, writing nothing', async ({
    page,
  }) => {
    const reason = `Actions need DBOS schema 126 or newer; this database is at ${fixture.schemaVersion}. Reads still work.`
    const names = ['billing-nightly-report', 'orders-nightly-report']
    const before = await Promise.all(names.map(storedOf))
    await signIn(page, stack.uiAdmin)
    await page.goto('/schedules')
    await expect(page.locator('[data-create="schedule"]')).toBeDisabled()
    await expect(page.locator('[data-reason="create"]')).toHaveText(reason)
    await expect(page.locator('[data-table-reason~="update"]')).toHaveText(reason)
    for (const name of names) {
      const row = rowOf(page, name)
      await expect(row).toBeVisible()
      const buttons = row.locator('[data-schedule-action]')
      expect(await buttons.count()).toBe(5)
      for (const button of await buttons.all()) await expect(button).toBeDisabled()
      await expect(row.locator('[data-reason]')).toHaveCount(0)
    }
    const signed = await activate(stack.uiAdmin)
    const target = names[0] as string
    const shown = await api(signed, 'GET', `/api/schedule-actions/context?name=${target}`)
    expect(shown.status).toBe(409)
    expect(shown.json.error).toBe('actions_unsupported_schema')
    for (const action of ['pause', 'resume', 'delete', 'trigger', 'backfill', 'update', 'create']) {
      const reply = await api(signed, 'POST', `/api/schedule-actions/${action}`, {
        name: target,
        scope: `1.${'a'.repeat(64)}`,
        workflowName: 'nightly_report',
        application: fixture.typescriptApp.name,
        cron: '0 3 * * *',
        context: 'null',
        start: '2026-01-01T00:00:00Z',
        end: '2026-01-04T00:00:00Z',
        requestId: randomUUID(),
        expectedCount: 1,
      })
      expect(reply.status, `${action}: ${reply.text}`).toBe(409)
      expect(reply.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    }
    expect(await Promise.all(names.map(storedOf))).toEqual(before)
    const entries = await auditFor(target)
    expect(entries.map((e) => e.outcome)).toEqual(Array(7).fill('refused'))
    expect(new Set(entries.map((e) => e.action))).toEqual(
      new Set([
        'schedule_pause',
        'schedule_resume',
        'schedule_delete',
        'schedule_trigger',
        'schedule_backfill',
        'schedule_update',
        'schedule_create',
      ]),
    )
    expectActor(entries, stack.uiAdmin.username)
  })
})

test.describe('on schema 126 or newer', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(fixture.schemaVersion < 126, 'actions need DBOS schema 126 or newer')
  })

  test('the row controls follow the language of the stored context: a Python schedule keeps pause and delete and the rest is disabled with the reason', async ({
    page,
  }) => {
    const python = unique('rows-py')
    const typescript = unique('rows-ts')
    await seed(python, 'Python')
    await seed(typescript, 'TypeScript')
    await signIn(page, stack.uiAdmin)
    await page.goto('/schedules')
    for (const action of ['pause', 'delete']) {
      await expect(buttonOf(page, python, action)).toBeEnabled()
    }
    for (const action of ['trigger', 'backfill', 'update']) {
      await expect(buttonOf(page, python, action)).toBeDisabled()
    }
    await expect(
      rowOf(page, python).locator('[data-reason="trigger backfill update"]'),
    ).toContainText(new RegExp(pythonReason, 'i'))
    for (const action of ['pause', 'trigger', 'backfill', 'update', 'delete']) {
      await expect(buttonOf(page, typescript, action)).toBeEnabled()
    }
    await expect(rowOf(page, typescript).locator('[data-reason]')).toHaveCount(0)
    await expect(page.locator('[data-create="schedule"]')).toBeEnabled()
  })

  test('the schedules the Python and TypeScript fixtures wrote themselves follow the same rule', async ({
    page,
  }) => {
    await signIn(page, stack.uiAdmin)
    await page.goto('/schedules')
    const py = 'orders-nightly-report'
    const ts = 'billing-nightly-report'
    await expect(rowOf(page, py)).toBeVisible()
    for (const action of ['trigger', 'backfill', 'update']) {
      await expect(buttonOf(page, py, action)).toBeDisabled()
    }
    await expect(rowOf(page, py).locator('[data-reason="trigger backfill update"]')).toContainText(
      new RegExp(pythonReason, 'i'),
    )
    for (const action of ['pause', 'delete']) await expect(buttonOf(page, py, action)).toBeEnabled()
    for (const action of ['trigger', 'update']) {
      await expect(buttonOf(page, ts, action)).toBeEnabled()
    }
    await expect(buttonOf(page, ts, 'backfill')).toBeDisabled()
    await expect(rowOf(page, ts).locator('[data-reason="backfill"]')).toContainText(
      'stores no time zone',
    )
    const before = await storedOf(py)
    const signed = await activate(stack.uiAdmin)
    const shown = await api(signed, 'GET', `/api/schedule-actions/context?name=${py}`)
    const refused = await api(signed, 'POST', '/api/schedule-actions/trigger', {
      name: py,
      scope: shown.json.scope,
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(refused.status).toBe(409)
    expect(String(refused.json.message)).toContain(pythonReason)
    expect(await storedOf(py)).toEqual(before)
    expect(await runsOf(py)).toEqual([])
  })

  test('an operator can pause, resume, trigger and backfill, but Edit, Delete and Create are disabled with the admin role as the reason; a viewer gets none', async ({
    page,
  }) => {
    const name = unique('roles')
    await seed(name, 'TypeScript')
    await activate(operatorLogin)
    await activate(viewerLogin)
    await signIn(page, operatorLogin)
    await page.goto('/schedules')
    for (const action of ['pause', 'trigger', 'backfill']) {
      await expect(buttonOf(page, name, action)).toBeEnabled()
    }
    for (const action of ['update', 'delete']) {
      await expect(buttonOf(page, name, action)).toBeDisabled()
      await expect(page.locator(`[data-table-reason~="${action}"]`)).toContainText(
        `needs the admin role; you are signed in as operator.`,
      )
    }
    await expect(page.locator('[data-create="schedule"]')).toBeDisabled()
    await page.context().clearCookies()
    await signIn(page, viewerLogin)
    await page.goto('/schedules')
    for (const button of await rowOf(page, name).locator('[data-schedule-action]').all()) {
      await expect(button).toBeDisabled()
    }
    await expect(page.locator('[data-create="schedule"]')).toBeDisabled()
    const signed = await activate(viewerLogin)
    const refused = await api(signed, 'POST', '/api/schedule-actions/pause', {
      name,
      scope: `1.${'a'.repeat(64)}`,
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(refused.status).toBe(403)
    const entries = await auditFor(name)
    expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual(['schedule_pause:refused'])
    expectActor(entries, viewerLogin.username)
    expect((await storedOf(name))?.status).toBe('ACTIVE')
  })

  test('pausing and resuming a Python schedule works through the confirmation, the outcome stays after the list refreshes, and both are audited', async ({
    page,
  }) => {
    const name = unique('pause-py')
    await seed(name, 'Python')
    await fastRefresh(page)
    await signIn(page, stack.uiAdmin)
    const dialog = await openRowDialog(page, name, 'pause')
    await expect(dialog).toContainText('While it is PAUSED no new run starts')
    await (await readyConfirm(page, 'pause')).click()
    const refreshed = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/schedules') &&
        response.request().headers()['x-background-poll'] === '1',
    )
    const done = page.locator('[data-action-done="pause"]')
    await expect(done).toContainText(`Paused ${name}`)
    await expect(rowOf(page, name).locator('[data-schedule-state]')).toHaveText('PAUSED')
    await expect(done).toBeVisible()
    await refreshed
    await expect(done).toBeVisible()
    await expect(rowOf(page, name).locator('[data-schedule-state]')).toHaveText('PAUSED')
    expect((await storedOf(name))?.status).toBe('PAUSED')
    await buttonOf(page, name, 'resume').click()
    await (await readyConfirm(page, 'resume')).click()
    await expect(page.locator('[data-action-done="resume"]')).toContainText(`Resumed ${name}`)
    await expect(rowOf(page, name).locator('[data-schedule-state]')).toHaveText('ACTIVE')
    expect((await storedOf(name))?.status).toBe('ACTIVE')
    const entries = await auditFor(name)
    expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual([
      'schedule_pause:attempted',
      'schedule_pause:succeeded',
      'schedule_resume:attempted',
      'schedule_resume:succeeded',
    ])
    expectActor(entries, stack.uiAdmin.username)
    expect(entries[1]).toMatchObject({
      connection_name: connectionName,
      target_ids: [name],
      parameters: { expectedCount: 1, affected: 1 },
    })
  })

  test('the delete confirmation names the permanent loss, closes on Escape and gives the focus back to its button, then deletes a Python schedule', async ({
    page,
  }) => {
    const name = unique('delete-py')
    await seed(name, 'Python')
    await signIn(page, stack.uiAdmin)
    const dialog = await openRowDialog(page, name, 'delete')
    const described = await dialog.getAttribute('aria-describedby')
    expect(described).not.toBeNull()
    await expect(page.locator(`[id="${described}"]`)).toContainText('Deletion is permanent')
    await expect(dialog).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(buttonOf(page, name, 'delete')).toBeFocused()
    expect(await storedOf(name)).toBeDefined()
    await buttonOf(page, name, 'delete').click()
    await (await readyConfirm(page, 'delete')).click()
    await expect(page.locator('[data-action-done="delete"]')).toContainText(`Deleted ${name}`)
    await expect(rowOf(page, name)).toHaveCount(0)
    await expect(page.locator('[data-action-done="delete"]')).toBeFocused()
    expect(await storedOf(name)).toBeUndefined()
    expect((await auditFor(name)).map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
  })

  test('the server refuses trigger, backfill and update for a Python schedule with the reason, audited, writing nothing', async () => {
    const name = unique('refuse-py')
    await seed(name, 'Python')
    const before = await storedOf(name)
    const signed = await activate(stack.uiAdmin)
    for (const [action, extra] of [
      ['trigger', {}],
      [
        'backfill',
        { start: '2026-01-01T00:00:00Z', end: '2026-01-04T00:00:00Z', expectedCount: 3 },
      ],
      ['update', { cron: '0 4 * * *' }],
    ] as const) {
      const shown = await api(signed, 'GET', `/api/schedule-actions/context?name=${name}`)
      const reply = await api(signed, 'POST', `/api/schedule-actions/${action}`, {
        name,
        scope: shown.json.scope,
        requestId: randomUUID(),
        expectedCount: 1,
        ...extra,
      })
      expect(reply.status, `${action}: ${reply.text}`).toBe(409)
      expect(String(reply.json.message)).toContain(pythonReason)
    }
    expect(await storedOf(name)).toEqual(before)
    expect(await runsOf(name)).toEqual([])
    const entries = await auditFor(name)
    expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual([
      'schedule_trigger:refused',
      'schedule_backfill:refused',
      'schedule_update:refused',
    ])
  })

  test('creating a schedule for the Python application is refused in the form with the reason, and the server refuses it too', async ({
    page,
  }) => {
    await signIn(page, stack.uiAdmin)
    await page.goto('/schedules')
    await page.locator('[data-create="schedule"]').click()
    const dialog = page.locator('[data-confirm="create"]')
    await dialog.locator('[data-schedule-name-input]').fill(unique('never'))
    await dialog.locator('[data-schedule-workflow-input]').fill('nightly_report')
    await dialog.locator('[data-schedule-application-input]').fill(fixture.pythonApp.name)
    await dialog.locator('[data-schedule-cron-input]').fill('0 3 * * *')
    await expect(dialog.locator('[data-application-verdict]')).toHaveAttribute(
      'data-application-verdict',
      'python',
    )
    await expect(dialog.locator('[data-action-error="refused"]')).toContainText(pythonReason)
    await expect(dialog.locator('[data-confirm-action="create"]')).toBeDisabled()
    const signed = await activate(stack.uiAdmin)
    const name = unique('never-api')
    const reply = await api(signed, 'POST', '/api/schedule-actions/create', {
      name,
      workflowName: 'nightly_report',
      application: fixture.pythonApp.name,
      cron: '0 3 * * *',
      context: 'null',
      requestId: randomUUID(),
      expectedCount: 1,
    })
    expect(reply.status).toBe(409)
    expect(String(reply.json.message)).toContain(pythonReason)
    expect(await storedOf(name)).toBeUndefined()
  })

  test.describe('with an executor on the live database', () => {
    test.beforeEach(({ baseURL: _baseURL }) => {
      test.skip(!stack.executors, 'FIXTURE_EXECUTORS=none: no executor is running')
    })

    test('triggering a TypeScript schedule starts one run in superjson that the TypeScript executor finishes, and a second use of the confirmation is refused', async ({
      page,
    }) => {
      const name = unique('trigger-ts')
      await seed(name, 'TypeScript')
      await signIn(page, stack.uiAdmin)
      const dialog = await openRowDialog(page, name, 'trigger')
      await expect(dialog).toContainText('This starts 1 run')
      await expect(dialog).toContainText('DBOS gives a trigger no request key')
      await (await readyConfirm(page, 'trigger')).click()
      const done = page.locator('[data-action-done="trigger"]')
      await expect(done).toContainText(`Triggered ${name}`)
      const id = (await page.locator('[data-trigger-link]').textContent()) ?? ''
      expect(id.startsWith(`sched-${name}-trigger-`)).toBe(true)
      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      const runs = await runsOf(name)
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({
        workflow_uuid: id,
        name: 'nightly_report',
        serialization: 'js_superjson',
        application_name: fixture.typescriptApp.name,
      })
      expect(runs[0]?.executor_id ?? '').not.toBe('')
      const entries = await auditFor(name)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      expect(entries[1]?.message).toBe(`started workflow ${id}`)
      expectActor(entries, stack.uiAdmin.username)
      const signed = await activate(stack.uiAdmin)
      const requestId = String(entries[1]?.parameters.requestId)
      const shown = await api(signed, 'GET', `/api/schedule-actions/context?name=${name}`)
      const again = await api(signed, 'POST', '/api/schedule-actions/trigger', {
        name,
        scope: shown.json.scope,
        requestId,
        expectedCount: 1,
      })
      expect(again.status).toBe(409)
      expect(again.json.error).toBe('already_attempted')
      expect(await runsOf(name)).toHaveLength(1)
    })

    test('backfilling a TypeScript schedule counts the runs exactly, enqueues one TypeScript run per tick, and a repeat adds none', async ({
      page,
    }) => {
      const name = unique('backfill-ts')
      await seed(name, 'TypeScript', { cron: '0 3 * * *', timezone: 'UTC' })
      await signIn(page, stack.uiAdmin)
      const dialog = await openRowDialog(page, name, 'backfill')
      await dialog.locator('[data-backfill-start]').fill('2026-01-01T00:00')
      await dialog.locator('[data-backfill-end]').fill('2026-01-04T00:00')
      await dialog.locator('[data-backfill-count]').click()
      await expect(dialog.locator('[data-backfill-runs]')).toHaveAttribute(
        'data-backfill-runs',
        '3',
      )
      await dialog.locator('[data-confirm-action="backfill"]').click()
      await expect(page.locator('[data-action-done="backfill"]')).toContainText('3 runs')
      const ids = [1, 2, 3].map((d) => `sched-${name}-2026-01-0${d}T03:00:00.000Z`)
      expect((await runsOf(name)).map((r) => r.workflow_uuid)).toEqual(ids)
      for (const run of await runsOf(name)) {
        expect(run.serialization).toBe('js_superjson')
        expect(run.application_name).toBe(fixture.typescriptApp.name)
      }
      for (const id of ids) expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      const signed = await activate(stack.uiAdmin)
      const shown = await api(signed, 'GET', `/api/schedule-actions/context?name=${name}`)
      const repeat = await api(signed, 'POST', '/api/schedule-actions/backfill', {
        name,
        scope: shown.json.scope,
        start: '2026-01-01T00:00:00Z',
        end: '2026-01-04T00:00:00Z',
        requestId: randomUUID(),
        expectedCount: 3,
      })
      expect(repeat.status, repeat.text).toBe(200)
      expect(await runsOf(name)).toHaveLength(3)
      const wrong = await api(signed, 'POST', '/api/schedule-actions/backfill', {
        name,
        scope: shown.json.scope,
        start: '2026-01-01T00:00:00Z',
        end: '2026-01-04T00:00:00Z',
        requestId: randomUUID(),
        expectedCount: 2,
      })
      expect(wrong.status).toBe(409)
      expect(wrong.json.error).toBe('count_changed')
    })

    test('creating a TypeScript schedule through the form lists it, stores superjson and runs in the TypeScript application; editing it changes only what was changed', async ({
      page,
    }) => {
      const name = unique('create-ts')
      seeded.push(name)
      await signIn(page, stack.uiAdmin)
      await page.goto('/schedules')
      await page.locator('[data-create="schedule"]').click()
      const dialog = page.locator('[data-confirm="create"]')
      await dialog.locator('[data-schedule-name-input]').fill(name)
      await dialog.locator('[data-schedule-workflow-input]').fill('nightly_report')
      await dialog.locator('[data-schedule-application-input]').fill(fixture.typescriptApp.name)
      await expect(dialog.locator('[data-application-verdict]')).toHaveAttribute(
        'data-application-verdict',
        'typescript',
      )
      await dialog.locator('[data-schedule-cron-input]').fill('0 3 * * *')
      await dialog.locator('[data-schedule-timezone-input]').fill('UTC')
      await dialog.locator('[data-schedule-context-input]').fill('{"audience": "ui"}')
      await expect(dialog.locator('[data-context-note]')).toContainText(
        'named arguments do not exist here',
      )
      await dialog.locator('[data-confirm-action="create"]').click()
      await expect(page.locator('[data-action-done="create"]')).toContainText(`Created ${name}`)
      await expect(rowOf(page, name)).toBeVisible()
      const row = await storedOf(name)
      expect(row).toMatchObject({
        status: 'ACTIVE',
        schedule: '0 3 * * *',
        cron_timezone: 'UTC',
        application_name: fixture.typescriptApp.name,
      })
      expect(JSON.parse(row?.context ?? 'null')).toMatchObject({
        json: { audience: 'ui' },
        __dbos_serializer: 'superjson',
      })
      await expect(rowOf(page, name).locator('[data-column="context-format"]')).toHaveText(
        'JSON text (superjson)',
      )
      await buttonOf(page, name, 'trigger').click()
      await (await readyConfirm(page, 'trigger')).click()
      const link = page.locator('[data-trigger-link]')
      const id = (await link.textContent()) ?? ''
      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')

      await buttonOf(page, name, 'update').click()
      const edit = page.locator('[data-confirm="update"]')
      await expect(edit.locator('[data-confirm-action="update"]')).toBeDisabled()
      await edit.locator('[data-schedule-cron-input]').fill('30 4 * * *')
      await edit.locator('[data-confirm-action="update"]').click()
      await expect(page.locator('[data-action-done="update"]')).toContainText(
        `Saved the changes to ${name}`,
      )
      const after = await storedOf(name)
      expect(after).toMatchObject({ schedule: '30 4 * * *', cron_timezone: 'UTC' })
      expect(after?.context).toBe(row?.context)
      const entries = await auditFor(name)
      expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual([
        'schedule_create:attempted',
        'schedule_create:succeeded',
        'schedule_trigger:attempted',
        'schedule_trigger:succeeded',
        'schedule_update:attempted',
        'schedule_update:succeeded',
      ])
      expect(JSON.stringify(entries)).not.toContain('"ui"')
    })
  })
})

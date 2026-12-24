import { randomBytes } from 'node:crypto'
import { expect, type Locator, type Page, test } from '@playwright/test'
import { DBOSClient } from 'dbos-sdk-v5-6'
import type { FixtureHandle } from '../harness/config.ts'
import {
  api,
  loadStack,
  pollStatus,
  query,
  type Signed,
  signInApi,
  urlWithDatabase,
  withClient,
} from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wfr_${tag}`
const connectionName = `workflow-restart-${tag}`
const liveConnectionName = `workflow-restart-live-${tag}`
const pane = '[data-pane="selected"]'
const operatorLogin = { username: `operator-${tag}`, password: `operator-password-${tag}` }
const liveLogin = { username: `live-${tag}`, password: `live-password-${tag}` }
const unserved = 'unsupported-executor-version'

type Language = 'Python' | 'TypeScript'
const languages: Language[] = ['Python', 'TypeScript']

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
let liveConnectionId = ''
let uniqueIndex = 0

const appOf = (language: Language) =>
  language === 'Python' ? fixture.pythonApp : fixture.typescriptApp
const writeRole = () => new URL(fixture.frozenWriteUrl).username
const cloneAdmin = () => urlWithDatabase(stack.adminUrl, clone)
const liveAdmin = () => urlWithDatabase(stack.adminUrl, fixture.database)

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
       from audit_log where $1 = any(target_ids) and actor = any($2::text[]) order by id`,
    [id, [operatorLogin.username, liveLogin.username]],
  )

type Row = { status: string; queue_name: string | null; completed_at: string | null }

const rowOf = async (url: string, id: string) =>
  (
    await query<Row>(
      url,
      'select status, queue_name, completed_at from dbos.workflow_status where workflow_uuid = $1',
      [id],
    )
  )[0]

const stepsOf = async (url: string, id: string) =>
  (
    await query<{ function_id: number }>(
      url,
      'select function_id from dbos.operation_outputs where workflow_uuid = $1 order by function_id',
      [id],
    )
  ).map((r) => r.function_id)

const outputRows = async (url: string, id: string) =>
  (
    await query<{ n: string }>(
      url,
      'select count(*) as n from dbos.workflow_output where workflow_uuid = $1',
      [id],
    )
  )[0]?.n

let sources: { app: string | null; name: string; status: string; id: string }[] = []

async function sourceWorkflow(
  language: Language,
  name: string,
  status: string,
  index = 0,
): Promise<string> {
  const ids = sources
    .filter((w) => w.app === appOf(language).name && w.name === name && w.status === status)
    .map((w) => w.id)
  const id = ids[index]
  if (id === undefined) {
    throw new Error(
      `the ${language} fixture has no ${status} ${name} workflow number ${index}; it has ${ids.length}`,
    )
  }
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

async function openPane(page: Page, id: string) {
  await page.goto(`/workflows?workflow=${encodeURIComponent(id)}`)
  const selected = page.locator(pane)
  await expect(selected.locator('[data-selected-id]')).toHaveText(id)
  return selected
}

async function resumeThroughThePane(selected: Locator) {
  await selected.locator('[data-action="resume"]').click()
  const confirm = selected.locator('[data-confirm="resume"]')
  await expect(confirm.locator('[data-affected]')).toHaveAttribute('data-affected', '1')
  await confirm.getByRole('button', { name: 'Confirm: resume 1 workflow' }).click()
  await expect(selected.locator('[data-action-done]')).toContainText('Resumed 1 workflow')
}

async function rewindThroughThePane(
  selected: Locator,
  startStep: number | null,
  numbering?: string,
) {
  await selected.locator('[data-action="rewind"]').click()
  const confirm = selected.locator('[data-confirm="rewind"]')
  await expect(confirm.locator('[data-affected]')).toHaveAttribute('data-affected', '1')
  if (numbering !== undefined) {
    await expect(confirm).toContainText(numbering)
  }
  await expect(confirm.locator('[data-rewind-deletes]')).toContainText(
    'every message sent to it that it has not consumed',
  )
  await expect(confirm.locator('[data-rewind-warning]')).toContainText('not rewound')
  if (startStep !== null) {
    await confirm.locator('[data-start-step]').selectOption(String(startStep))
  }
  const where = startStep === null || startStep === 0 ? 'to the beginning' : `to step ${startStep}`
  await confirm.getByRole('button', { name: `Confirm: rewind 1 workflow ${where}` }).click()
  await expect(selected.locator('[data-action-done]')).toContainText(`Rewound 1 workflow ${where}`)
}

async function activate(who: { username: string; password: string }, id: string) {
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  const signed = await signInApi(uiBase, who)
  const active = await api(signed, 'PUT', '/api/active-connection', { id })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
  return signed
}

type Counted = { a: number; b: number; c: number }

async function countedRuns(id: string): Promise<Counted> {
  const rows = await query<{ step: string; n: number }>(
    liveAdmin(),
    `select step, count(*)::int as n from public.fixture_step_runs where workflow_id = $1 group by step`,
    [id],
  )
  const of = (step: string) => rows.find((r) => r.step === step)?.n ?? 0
  return { a: of('counted_a'), b: of('counted_b'), c: of('counted_c') }
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string) {
  const deadline = Date.now() + 60_000
  let last = await read()
  while (!done(last)) {
    if (Date.now() > deadline) {
      throw new Error(`${what} did not happen in 60 seconds; last seen ${JSON.stringify(last)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
    last = await read()
  }
  return last
}

async function enqueueCounted(language: Language, holdAfterB: boolean): Promise<string> {
  uniqueIndex += 1
  const id = `restart-${language.toLowerCase()}-${fixture.id}-${tag}-${uniqueIndex}`
  const client = await DBOSClient.create({ systemDatabaseUrl: fixture.writeUrl })
  try {
    if (language === 'Python') {
      await client.enqueuePortable(
        {
          workflowName: 'counted_order',
          queueName: 'py-orders',
          workflowID: id,
          appVersion: fixture.pythonApp.version,
        },
        [uniqueIndex, holdAfterB],
      )
    } else {
      await client.enqueue(
        {
          workflowName: 'counted_order',
          queueName: 'ts-orders',
          workflowID: id,
          appVersion: fixture.typescriptApp.version,
        },
        uniqueIndex,
        holdAfterB,
      )
    }
  } finally {
    await client.destroy()
  }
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
  sources = (
    await query<{ app: string | null; name: string; status: string; id: string }>(
      cloneAdmin(),
      `select application_name as app, name, status, workflow_uuid as id
         from dbos.workflow_status order by created_at, workflow_uuid`,
    )
  ).filter((w) => w.app !== null)
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  admin = await signInApi(uiBase, stack.uiAdmin)
  for (const who of [operatorLogin, liveLogin]) {
    const made = await api(admin, 'POST', '/api/users', { ...who, role: 'operator' })
    if (made.status !== 201) throw new Error(`the operator was not created: ${made.text}`)
  }
  const saved = await api(admin, 'POST', '/api/connections', {
    name: connectionName,
    readUrl: urlWithDatabase(fixture.frozenReadOnlyUrl, clone),
    writeUrl: urlWithDatabase(fixture.frozenWriteUrl, clone),
  })
  if (saved.status !== 201) throw new Error(`the connection was not saved: ${saved.text}`)
  connectionId = String(saved.json.id)
  const live = await api(admin, 'POST', '/api/connections', {
    name: liveConnectionName,
    readUrl: fixture.readOnlyUrl,
    writeUrl: fixture.writeUrl,
  })
  if (live.status !== 201) throw new Error(`the connection was not saved: ${live.text}`)
  liveConnectionId = String(live.json.id)
})

test.afterAll(async () => {
  for (const id of [connectionId, liveConnectionId]) {
    if (id !== '') await api(admin, 'DELETE', `/api/connections/${id}`)
  }
  await withClient(stack.adminUrl, (c) =>
    c.query(`drop database if exists "${clone}" with (force)`),
  )
})

test.use({ viewport: { width: 1440, height: 900 } })

test.describe('on a schema 125 database', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(fixture.schemaVersion >= 126, 'this check is for the schema 125 fixture')
  })

  for (const language of languages) {
    test(`Resume and Rewind say actions need schema 126 and the server refuses them for ${language}, audited`, async ({
      page,
    }) => {
      const signed = await activate(operatorLogin, connectionId)
      const canceled = await sourceWorkflow(language, 'sleeps_for_a_day', 'CANCELLED')
      const finished = await sourceWorkflow(language, 'process_order', 'SUCCESS')
      const reason = `Actions need DBOS schema 126 or newer; this database is at ${fixture.schemaVersion}. Reads still work.`
      await signIn(page, operatorLogin)
      for (const [action, id] of [
        ['resume', canceled],
        ['rewind', finished],
      ] as const) {
        const selected = await openPane(page, id)
        await expect(selected.locator(`[data-action="${action}"]`)).toBeDisabled()
        await expect(selected.locator(`[data-reason="${action}"]`)).toHaveText(reason)
        const before = await rowOf(cloneAdmin(), id)
        const steps = await stepsOf(cloneAdmin(), id)
        const refused = await api(signed, 'POST', `/api/workflow-actions/${action}`, {
          id,
          expectedCount: 1,
          scope: 'unused',
          ...(action === 'rewind' ? { startStep: 0 } : {}),
        })
        expect(refused.status).toBe(409)
        expect(refused.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
        expect(await rowOf(cloneAdmin(), id)).toEqual(before)
        expect(await stepsOf(cloneAdmin(), id)).toEqual(steps)
        const entries = await auditFor(id)
        expect(entries.map((e) => e.outcome)).toEqual(['refused'])
        expect(entries[0]).toMatchObject({ action, message: reason })
      }
    })
  }
})

test.describe('on schema 126 or newer, against a copy of the fixture', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(fixture.schemaVersion < 126, 'actions need DBOS schema 126 or newer')
  })

  for (const language of languages) {
    test(`resumes a canceled ${language} workflow: queued again under its id, its steps kept, audited`, async ({
      page,
    }) => {
      await activate(operatorLogin, connectionId)
      const id = await sourceWorkflow(language, 'sleeps_for_a_day', 'CANCELLED')
      const steps = await stepsOf(cloneAdmin(), id)
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await expect(selected.locator('[data-status]').first()).toHaveText(/CANCELLED/)
      await expect(selected.locator('[data-action="resume"]')).toBeEnabled()
      await resumeThroughThePane(selected)

      await expect(selected.locator('[data-status]').first()).toHaveText(/ENQUEUED/)
      expect(await rowOf(cloneAdmin(), id)).toMatchObject({
        status: 'ENQUEUED',
        completed_at: null,
      })
      expect(await stepsOf(cloneAdmin(), id)).toEqual(steps)
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      expect(entries[1]).toMatchObject({
        actor: operatorLogin.username,
        actor_role: 'operator',
        action: 'resume',
        connection_name: connectionName,
        target_ids: [id],
      })
    })

    test(`resumes a ${language} workflow that ran out of retries`, async ({ page }) => {
      await activate(operatorLogin, connectionId)
      const id = await sourceWorkflow(
        language,
        'crashes_the_process',
        'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
      )
      const steps = await stepsOf(cloneAdmin(), id)
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await resumeThroughThePane(selected)
      expect((await rowOf(cloneAdmin(), id))?.status).toBe('ENQUEUED')
      expect(await stepsOf(cloneAdmin(), id)).toEqual(steps)
    })

    test(`refuses Resume for a failed ${language} workflow and points to Rewind`, async ({
      page,
    }) => {
      const signed = await activate(operatorLogin, connectionId)
      const id = await sourceWorkflow(language, 'fails_at_step', 'ERROR')
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await expect(selected.locator('[data-action="resume"]')).toBeDisabled()
      await expect(selected.locator('[data-reason="resume"]')).toContainText('use Rewind')
      await expect(selected.locator('[data-action="rewind"]')).toBeEnabled()
      const refused = await api(signed, 'POST', '/api/workflow-actions/resume', {
        id,
        expectedCount: 1,
        scope: 'unused',
      })
      expect(refused.status).toBe(409)
      expect(refused.json.error).toBe('not_applicable')
      expect((await rowOf(cloneAdmin(), id))?.status).toBe('ERROR')
      expect((await auditFor(id)).map((e) => e.outcome)).toEqual(['refused'])
    })

    test(`refuses Rewind for a pending ${language} workflow and says to cancel it first`, async ({
      page,
    }) => {
      const signed = await activate(operatorLogin, connectionId)
      const id = await sourceWorkflow(language, 'waits_for_message', 'PENDING')
      const steps = await stepsOf(cloneAdmin(), id)
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await expect(selected.locator('[data-action="rewind"]')).toBeDisabled()
      await expect(selected.locator('[data-reason="rewind"]')).toContainText('cancel it first')
      const refused = await api(signed, 'POST', '/api/workflow-actions/rewind', {
        id,
        expectedCount: 1,
        scope: 'unused',
        startStep: 0,
      })
      expect(refused.status).toBe(409)
      expect(String(refused.json.message)).toContain('cancel it first')
      expect((await rowOf(cloneAdmin(), id))?.status).toBe('PENDING')
      expect(await stepsOf(cloneAdmin(), id)).toEqual(steps)
      expect((await auditFor(id)).map((e) => e.outcome)).toEqual(['refused'])
    })

    test(`rewinds a finished ${language} workflow from the beginning by default`, async ({
      page,
    }) => {
      await activate(operatorLogin, connectionId)
      const id = await sourceWorkflow(language, 'process_order', 'SUCCESS', 0)
      const steps = await stepsOf(cloneAdmin(), id)
      expect(steps.length).toBeGreaterThan(2)
      expect(steps[0]).toBe(language === 'Python' ? 1 : 0)
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await rewindThroughThePane(
        selected,
        null,
        language === 'Python' ? 'its steps start at 1' : 'its steps start at 0',
      )

      await expect(selected.locator('[data-status]').first()).toHaveText(/ENQUEUED/)
      expect(await rowOf(cloneAdmin(), id)).toMatchObject({
        status: 'ENQUEUED',
        completed_at: null,
      })
      expect(await stepsOf(cloneAdmin(), id)).toEqual([])
      expect(await outputRows(cloneAdmin(), id)).toBe('0')
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      expect(entries[1]).toMatchObject({ action: 'rewind', target_ids: [id] })
      expect(entries[1]?.parameters).toMatchObject({ startStep: 0, expectedCount: 1 })
    })

    test(`rewinds a finished ${language} workflow from a chosen step and keeps the steps before it`, async ({
      page,
    }) => {
      await activate(operatorLogin, connectionId)
      const id = await sourceWorkflow(language, 'process_order', 'SUCCESS', 1)
      const steps = await stepsOf(cloneAdmin(), id)
      const chosen = steps[1]
      if (chosen === undefined) throw new Error(`${id} has fewer than two steps`)
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await rewindThroughThePane(selected, chosen)
      expect(await stepsOf(cloneAdmin(), id)).toEqual(steps.filter((step) => step < chosen))
      expect((await rowOf(cloneAdmin(), id))?.status).toBe('ENQUEUED')
      const entries = await auditFor(id)
      expect(entries[1]?.parameters).toMatchObject({ startStep: chosen })
    })
  }

  for (const language of languages) {
    test(`offers only the stored steps of a ${language} workflow and refuses a step past them`, async ({
      page,
    }) => {
      const signed = await activate(operatorLogin, connectionId)
      const id = await sourceWorkflow(language, 'process_order', 'SUCCESS', 3)
      const steps = await stepsOf(cloneAdmin(), id)
      const last = steps.at(-1)
      if (last === undefined) throw new Error(`${id} has no steps`)
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await selected.locator('[data-action="rewind"]').click()
      const confirm = selected.locator('[data-confirm="rewind"]')
      await expect(confirm.locator('[data-affected]')).toBeVisible()
      const offered = await confirm
        .locator('[data-start-step] option')
        .evaluateAll((nodes) => nodes.map((n) => (n as HTMLOptionElement).value))
      expect(offered).toEqual(['0', ...steps.filter((step) => step !== 0).map(String)])

      const scope = await api(signed, 'GET', `/api/workflow-actions/rewind?id=${id}`)
      expect(scope.status).toBe(200)
      const refused = await api(signed, 'POST', '/api/workflow-actions/rewind', {
        id,
        expectedCount: 1,
        scope: String(scope.json.scope),
        startStep: last + 100,
      })
      expect(refused.status).toBe(409)
      expect(refused.json.error).toBe('unknown_step')
      expect((await rowOf(cloneAdmin(), id))?.status).toBe('SUCCESS')
      expect(await stepsOf(cloneAdmin(), id)).toEqual(steps)
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['refused'])
    })
  }

  test('shows the person the error when the database rejects a rewind, keeps the steps and audits the failure', async ({
    page,
  }) => {
    await activate(operatorLogin, connectionId)
    const id = await sourceWorkflow('TypeScript', 'process_order', 'SUCCESS', 2)
    const steps = await stepsOf(cloneAdmin(), id)
    await withClient(cloneAdmin(), (c) =>
      c.query(`revoke update on dbos.workflow_status from ${writeRole()}`),
    )
    try {
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await selected.locator('[data-action="rewind"]').click()
      const confirm = selected.locator('[data-confirm="rewind"]')
      await confirm.getByRole('button', { name: /Confirm: rewind 1 workflow/ }).click()
      await expect(confirm.locator('[data-action-error]')).toContainText(
        'not allowed to change the DBOS database',
      )
      expect((await rowOf(cloneAdmin(), id))?.status).toBe('SUCCESS')
      expect(await stepsOf(cloneAdmin(), id)).toEqual(steps)
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'failed'])
      expect(entries[1]?.message).toContain('not allowed to change the DBOS database')
    } finally {
      await withClient(cloneAdmin(), (c) =>
        c.query(`grant update on dbos.workflow_status to ${writeRole()}`),
      )
    }
  })

  test('shows no hint for an enqueued workflow when an executor of its application version was seen', async ({
    page,
  }) => {
    await activate(operatorLogin, connectionId)
    const app = fixture.typescriptApp
    const now = Date.now()
    const id = `enqueued-seen-${tag}`
    await withClient(cloneAdmin(), async (c) => {
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, application_version, application_name, executor_id,
            created_at, updated_at, started_at_epoch_ms, completed_at)
         values ($1, 'SUCCESS', 'seen_marker', $2, $3, 'executor-seen', $4, $4, $4, $4)`,
        [`seen-marker-${tag}`, app.version, app.name, now],
      )
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name, created_at, updated_at)
         values ($1, 'ENQUEUED', 'waits', 'ts-orders', $2, $3, $4, $4)`,
        [id, app.version, app.name, now],
      )
    })
    await signIn(page, operatorLogin)
    const selected = await openPane(page, id)
    await expect(selected.locator('[data-slot="enqueued-hint"]')).toBeAttached()
    await expect(selected.locator('[data-executor-hint]')).toHaveCount(0)
  })
})

test.describe('the hint for a workflow that stays enqueued', () => {
  test('says no executor runs the application version, for each fixture workflow enqueued under one nobody runs', async ({
    page,
  }) => {
    await activate(liveLogin, liveConnectionId)
    const rows = await query<{ workflow_uuid: string }>(
      fixture.readOnlyUrl,
      `select workflow_uuid from dbos.workflow_status
        where queue_name = 'unserved' and application_version = $1 order by created_at`,
      [unserved],
    )
    expect(rows.length).toBe(2)
    await signIn(page, liveLogin)
    for (const row of rows) {
      const selected = await openPane(page, row.workflow_uuid)
      await expect(selected.locator('[data-status]').first()).toHaveText(/ENQUEUED/)
      const hint = selected.locator('[data-executor-hint="none_seen"]')
      await expect(hint).toContainText('No executor running')
      await expect(hint).toContainText(unserved)
      await expect(hint).toContainText('inferred from recent executor ids')
    }
  })
})

test.describe('a resumed workflow of a version no executor runs', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(fixture.schemaVersion < 126, 'actions need DBOS schema 126 or newer')
  })

  for (const language of languages) {
    test(`stays enqueued and the pane says so (${language})`, async ({ page }) => {
      await activate(liveLogin, liveConnectionId)
      const rows = await query<{ workflow_uuid: string }>(
        fixture.readOnlyUrl,
        `select workflow_uuid from dbos.workflow_status
          where application_name = $1 and name = 'sleeps_for_a_day' and status = 'CANCELLED'
          order by created_at limit 1`,
        [appOf(language).name],
      )
      const id = rows[0]?.workflow_uuid
      if (id === undefined) throw new Error(`the ${language} fixture has no canceled workflow`)
      const version = `nobody-runs-${tag}-${language.toLowerCase()}`
      await query(
        liveAdmin(),
        'update dbos.workflow_status set application_version = $2 where workflow_uuid = $1',
        [id, version],
      )
      await signIn(page, liveLogin)
      const selected = await openPane(page, id)
      await resumeThroughThePane(selected)
      await expect(selected.locator('[data-status]').first()).toHaveText(/ENQUEUED/)
      const hint = selected.locator('[data-executor-hint="none_seen"]')
      await expect(hint).toContainText(version)
      await expect(hint).toContainText('may wait until one starts')
      expect(await pollStatus(fixture, id, 'SUCCESS', 8_000)).toBe('ENQUEUED')
    })
  }
})

test.describe('with an executor, on the live database', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(!stack.executors, 'FIXTURE_EXECUTORS=none: no executor is running')
    test.skip(fixture.schemaVersion < 126, 'actions need DBOS schema 126 or newer')
  })

  for (const language of languages) {
    test(`resume continues a canceled ${language} workflow from its last completed step`, async ({
      page,
    }) => {
      await activate(liveLogin, liveConnectionId)
      const id = await enqueueCounted(language, true)
      expect(await pollStatus(fixture, id, 'CANCELLED', 60_000)).toBe('CANCELLED')
      expect(await countedRuns(id)).toEqual({ a: 1, b: 1, c: 0 })
      const stepsBefore = await stepsOf(fixture.readOnlyUrl, id)
      expect(stepsBefore.length).toBe(2)
      await query(liveAdmin(), 'insert into public.fixture_release (workflow_id) values ($1)', [id])

      await signIn(page, liveLogin)
      const selected = await openPane(page, id)
      await expect(selected.locator('[data-status]').first()).toHaveText(/CANCELLED/)
      await resumeThroughThePane(selected)

      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      expect(await countedRuns(id)).toEqual({ a: 1, b: 1, c: 1 })
      await expect(selected.locator('[data-status]').first()).toHaveText(/SUCCESS/, {
        timeout: 30_000,
      })
      expect((await stepsOf(fixture.readOnlyUrl, id)).slice(0, 2)).toEqual(stepsBefore)
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
    })

    test(`rewind re-runs a finished ${language} workflow under the same id from the chosen step`, async ({
      page,
    }) => {
      await activate(liveLogin, liveConnectionId)
      const id = await enqueueCounted(language, false)
      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      expect(await countedRuns(id)).toEqual({ a: 1, b: 1, c: 1 })
      const steps = await stepsOf(fixture.readOnlyUrl, id)
      expect(steps.length).toBe(3)
      const third = steps[2]
      if (third === undefined) throw new Error(`${id} has fewer than three steps`)
      expect(steps[0]).toBe(language === 'Python' ? 1 : 0)

      await signIn(page, liveLogin)
      const selected = await openPane(page, id)
      await rewindThroughThePane(selected, third)

      await waitFor(
        () => countedRuns(id),
        (runs) => runs.c === 2,
        'the chosen step running again',
      )
      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      expect(await countedRuns(id)).toEqual({ a: 1, b: 1, c: 2 })
      expect(await stepsOf(fixture.readOnlyUrl, id)).toEqual(steps)
      await expect(selected.locator('[data-status]').first()).toHaveText(/SUCCESS/, {
        timeout: 30_000,
      })
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      expect(entries[1]?.parameters).toMatchObject({ startStep: third })
    })
  }
})

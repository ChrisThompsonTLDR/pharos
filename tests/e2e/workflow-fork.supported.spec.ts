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
const clone = `wff_${tag}`
const connectionName = `workflow-fork-${tag}`
const liveConnectionName = `workflow-fork-live-${tag}`
const pane = '[data-pane="selected"]'
const operatorLogin = { username: `fork-operator-${tag}`, password: `operator-password-${tag}` }
const liveLogin = { username: `fork-live-${tag}`, password: `live-password-${tag}` }

type Language = 'Python' | 'TypeScript'
const languages: Language[] = ['Python', 'TypeScript']

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
let liveConnectionId = ''
let uniqueIndex = 0
const userIds = new Map<string, string>()

function expectActor(entries: readonly Audit[], username: string) {
  const id = userIds.get(username)
  expect(id, `no id for ${username}`).toBeDefined()
  expect(entries.length).toBeGreaterThan(0)
  for (const entry of entries) {
    expect(entry.actor_id, `${entry.outcome} entry`).toBe(id)
  }
}

const appOf = (language: Language) =>
  language === 'Python' ? fixture.pythonApp : fixture.typescriptApp
const cloneAdmin = () => urlWithDatabase(stack.adminUrl, clone)
const liveAdmin = () => urlWithDatabase(stack.adminUrl, fixture.database)
const writeRole = () => new URL(fixture.frozenWriteUrl).username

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
       from audit_log where $1 = any(target_ids) and actor = any($2::text[]) order by id`,
    [id, [operatorLogin.username, liveLogin.username]],
  )

type Row = {
  status: string
  queue_name: string | null
  application_version: string | null
  forked_from: string | null
  was_forked_from: boolean
  name: string
}

const rowOf = async (url: string, id: string) =>
  (
    await query<Row>(
      url,
      `select status, queue_name, application_version, forked_from, was_forked_from, name
         from dbos.workflow_status where workflow_uuid = $1`,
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

const workflowCount = async (url: string) =>
  (await query<{ n: string }>(url, 'select count(*) as n from dbos.workflow_status'))[0]?.n

let sources: { app: string | null; name: string; status: string; id: string }[] = []

function sourceWorkflow(language: Language, name: string, status: string, index = 0): string {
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

type ForkChoice = { startStep?: number; version?: string; queue?: string }

async function forkThroughThePane(selected: Locator, choice: ForkChoice = {}): Promise<string> {
  await selected.locator('[data-action="fork"]').click()
  const confirm = selected.locator('[data-confirm="fork"]')
  await expect(confirm.locator('[data-affected]')).toHaveAttribute('data-affected', '1')
  if (choice.startStep !== undefined) {
    await confirm.locator('[data-start-step]').selectOption(String(choice.startStep))
  }
  if (choice.version !== undefined) {
    await confirm.locator('[data-fork-version]').fill(choice.version)
  }
  if (choice.queue !== undefined) {
    await confirm.locator('[data-fork-queue]').fill(choice.queue)
  }
  const where =
    choice.startStep === undefined || choice.startStep === 0
      ? 'from the beginning'
      : `from step ${choice.startStep}`
  await confirm.getByRole('button', { name: `Confirm: fork ${where}` }).click()
  const done = selected.locator('[data-forked]')
  await expect(done).toContainText('Forked')
  const id = await done.getAttribute('data-forked')
  if (id === null) throw new Error('the fork notice carries no new workflow id')
  return id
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

async function enqueueCounted(language: Language): Promise<string> {
  uniqueIndex += 1
  const id = `fork-${language.toLowerCase()}-${fixture.id}-${tag}-${uniqueIndex}`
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
        [uniqueIndex, false],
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
        false,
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
  const ids = await query<{ username: string; id: string }>(
    fixture.storeUrl,
    'select username, id::text as id from users where username = any($1::text[])',
    [[operatorLogin.username, liveLogin.username]],
  )
  for (const row of ids) userIds.set(row.username, row.id)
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
    test(`Fork says actions need schema 126 and the server refuses it for ${language}, audited, creating nothing`, async ({
      page,
    }) => {
      const signed = await activate(operatorLogin, connectionId)
      const id = sourceWorkflow(language, 'process_order', 'SUCCESS')
      const reason = `Actions need DBOS schema 126 or newer; this database is at ${fixture.schemaVersion}. Reads still work.`
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await expect(selected.locator('[data-action="fork"]')).toBeDisabled()
      await expect(selected.locator('[data-reason="fork"]')).toHaveText(reason)
      const before = await workflowCount(cloneAdmin())
      const original = await rowOf(cloneAdmin(), id)
      const refused = await api(signed, 'POST', '/api/workflow-actions/fork', {
        id,
        expectedCount: 1,
        scope: 'unused',
        startStep: 0,
      })
      expect(refused.status).toBe(409)
      expect(refused.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
      expect(await workflowCount(cloneAdmin())).toBe(before)
      expect(await rowOf(cloneAdmin(), id)).toEqual(original)
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['refused'])
      expectActor(entries, operatorLogin.username)
      expect(entries[0]).toMatchObject({ action: 'fork', message: reason })
    })
  }
})

test.describe('on schema 126 or newer, against a copy of the fixture', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(fixture.schemaVersion < 126, 'actions need DBOS schema 126 or newer')
  })

  for (const language of languages) {
    test(`forks a finished ${language} workflow from a chosen step: a new id with a link, the earlier steps copied, the original untouched, audited`, async ({
      page,
    }) => {
      await activate(operatorLogin, connectionId)
      const id = sourceWorkflow(language, 'process_order', 'SUCCESS', 0)
      const steps = await stepsOf(cloneAdmin(), id)
      expect(steps.length).toBeGreaterThan(2)
      const chosen = steps[2]
      if (chosen === undefined) throw new Error(`${id} has fewer than three steps`)
      const originalRow = await rowOf(cloneAdmin(), id)
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await selected.locator('[data-action="fork"]').click()
      const confirm = selected.locator('[data-confirm="fork"]')
      await expect(confirm.locator('[data-affected]')).toBeVisible()
      await expect(confirm).toContainText(
        language === 'Python' ? 'its steps start at 1' : 'its steps start at 0',
      )
      const offered = await confirm
        .locator('[data-start-step] option')
        .evaluateAll((nodes) => nodes.map((n) => (n as HTMLOptionElement).value))
      expect(offered).toEqual(['0', ...steps.filter((step) => step !== 0).map(String)])
      await confirm.locator('[data-start-step]').selectOption(String(chosen))
      await expect(confirm.locator('[data-fork-copied]')).toContainText(
        `${steps.filter((step) => step < chosen).length} steps copied and not run again`,
      )
      await expect(confirm.locator('[data-fork-new-id]')).toContainText('a new id')
      await expect(confirm.locator('[data-fork-version-after]')).toContainText(
        appOf(language).version,
      )
      await confirm.getByRole('button', { name: `Confirm: fork from step ${chosen}` }).click()

      const done = selected.locator('[data-forked]')
      await expect(done).toContainText('The original is unchanged')
      const newId = await done.getAttribute('data-forked')
      if (newId === null) throw new Error('no new id was shown')
      expect(newId).not.toBe(id)
      await expect(done.locator('[data-fork-link]')).toHaveText(newId)

      expect(await rowOf(cloneAdmin(), id)).toMatchObject({
        status: originalRow?.status,
        queue_name: originalRow?.queue_name,
        was_forked_from: true,
      })
      expect(await stepsOf(cloneAdmin(), id)).toEqual(steps)
      expect(await rowOf(cloneAdmin(), newId)).toMatchObject({
        status: 'ENQUEUED',
        forked_from: id,
        name: originalRow?.name,
        application_version: originalRow?.application_version,
      })
      expect(await stepsOf(cloneAdmin(), newId)).toEqual(steps.filter((step) => step < chosen))

      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
      expectActor(entries, operatorLogin.username)
      expect(entries[1]).toMatchObject({
        actor: operatorLogin.username,
        actor_role: 'operator',
        action: 'fork',
        connection_name: connectionName,
        target_ids: [id],
      })
      expect(entries[1]?.parameters).toMatchObject({
        startStep: chosen,
        expectedCount: 1,
        newWorkflowId: newId,
      })

      await expect(page.locator(`[data-workflow-id="${newId}"]`)).toBeVisible()
      await done.locator('[data-fork-link]').click()
      await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(newId)
      await expect(page.locator(pane).locator('[data-status]').first()).toHaveText(/ENQUEUED/)
      await expect(page.locator(`[data-workflow-id="${newId}"]`)).toBeVisible()
    })

    test(`the link to a ${language} fork leaves a status filter that would hide it, and the new workflow is in the list`, async ({
      page,
    }) => {
      await activate(operatorLogin, connectionId)
      const id = sourceWorkflow(language, 'process_order', 'SUCCESS', 2)
      await signIn(page, operatorLogin)
      await page.goto(`/workflows?status=SUCCESS&workflow=${encodeURIComponent(id)}`)
      const selected = page.locator(pane)
      await expect(selected.locator('[data-selected-id]')).toHaveText(id)
      const newId = await forkThroughThePane(selected)
      await expect(page.locator(`[data-workflow-id="${newId}"]`)).toHaveCount(0)
      await selected.locator('[data-fork-link]').click()
      await expect(page).not.toHaveURL(/status=/)
      await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(newId)
      await expect(page.locator(`[data-workflow-id="${newId}"]`)).toBeVisible()
    })

    test(`a ${language} fork after the stream is closed carries the event and the stream rows`, async ({
      page,
    }) => {
      await activate(operatorLogin, connectionId)
      const id = sourceWorkflow(language, 'process_order', 'SUCCESS', 0)
      const steps = await stepsOf(cloneAdmin(), id)
      const last = steps.at(-1)
      if (last === undefined) throw new Error(`${id} has no steps`)
      const events = (workflow: string) =>
        query<{ key: string; value: string }>(
          cloneAdmin(),
          'select key, value from dbos.workflow_events where workflow_uuid = $1 order by key',
          [workflow],
        )
      const streams = (workflow: string) =>
        query<{ key: string; offset: number; value: string | null }>(
          cloneAdmin(),
          'select key, "offset", value from dbos.streams where workflow_uuid = $1 order by key, "offset"',
          [workflow],
        )
      const originalEvents = await events(id)
      const originalStreams = await streams(id)
      expect(originalEvents.map((e) => e.key)).toEqual(['stage'])
      expect(originalStreams.length).toBeGreaterThanOrEqual(3)
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      const newId = await forkThroughThePane(selected, { startStep: last })
      expect(await events(newId)).toEqual(originalEvents)
      expect(await streams(newId)).toEqual(originalStreams)
      expect(await stepsOf(cloneAdmin(), newId)).toEqual(steps.filter((step) => step < last))
    })

    test(`forks a ${language} workflow from its first step and puts the fork on another queue`, async ({
      page,
    }) => {
      await activate(operatorLogin, connectionId)
      const id = sourceWorkflow(language, 'process_order', 'SUCCESS', 1)
      const steps = await stepsOf(cloneAdmin(), id)
      const first = steps[0]
      if (first === undefined) throw new Error(`${id} has no steps`)
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      const queue = `fork-queue-${tag}`
      await selected.locator('[data-action="fork"]').click()
      const form = selected.locator('[data-confirm="fork"]')
      await expect(form.locator('[data-affected]')).toBeVisible()
      await form.locator('[data-fork-queue]').fill(queue)
      await expect(form.locator('[data-queue-warning]')).toContainText(
        `No queue named ${queue} is registered`,
      )
      await form.locator('[data-fork-queue]').fill('_dbos_internal_queue')
      await expect(form.locator('[data-queue-warning]')).toHaveCount(0)
      await form.getByRole('button', { name: 'Do not fork' }).click()
      const newId = await forkThroughThePane(selected, { startStep: first, queue })
      expect(await rowOf(cloneAdmin(), newId)).toMatchObject({
        status: 'ENQUEUED',
        queue_name: queue,
        forked_from: id,
      })
      expect(await stepsOf(cloneAdmin(), newId)).toEqual([])
      expect(await stepsOf(cloneAdmin(), id)).toEqual(steps)
      const entries = await auditFor(id)
      expect(entries[1]?.parameters).toMatchObject({ startStep: first, queueName: queue })
    })

    test(`refuses a step the ${language} workflow does not have, audited, creating nothing`, async ({
      page,
    }) => {
      const signed = await activate(operatorLogin, connectionId)
      const id = sourceWorkflow(language, 'process_order', 'SUCCESS', 3)
      const steps = await stepsOf(cloneAdmin(), id)
      const last = steps.at(-1)
      if (last === undefined) throw new Error(`${id} has no steps`)
      await signIn(page, operatorLogin)
      await openPane(page, id)
      const scope = await api(signed, 'GET', `/api/workflow-actions/fork?id=${id}`)
      expect(scope.status).toBe(200)
      const before = await workflowCount(cloneAdmin())
      const refused = await api(signed, 'POST', '/api/workflow-actions/fork', {
        id,
        expectedCount: 1,
        scope: String(scope.json.scope),
        startStep: last + 100,
      })
      expect(refused.status).toBe(409)
      expect(refused.json.error).toBe('unknown_step')
      expect(await workflowCount(cloneAdmin())).toBe(before)
      const entries = await auditFor(id)
      expect(entries.map((e) => e.outcome)).toEqual(['refused'])
      expectActor(entries, operatorLogin.username)
    })
  }

  test('shows the person the error when the database rejects a fork, creates nothing and audits the failure', async ({
    page,
  }) => {
    await activate(operatorLogin, connectionId)
    const id = sourceWorkflow('TypeScript', 'process_order', 'SUCCESS', 2)
    const before = await workflowCount(cloneAdmin())
    const earlier = (await auditFor(id)).length
    await withClient(cloneAdmin(), (c) =>
      c.query(`revoke insert on dbos.workflow_status from ${writeRole()}`),
    )
    try {
      await signIn(page, operatorLogin)
      const selected = await openPane(page, id)
      await selected.locator('[data-action="fork"]').click()
      const confirm = selected.locator('[data-confirm="fork"]')
      await confirm.getByRole('button', { name: /Confirm: fork/ }).click()
      await expect(confirm.locator('[data-action-error]')).toContainText(
        'not allowed to change the DBOS database',
      )
      expect(await workflowCount(cloneAdmin())).toBe(before)
      const entries = (await auditFor(id)).slice(earlier)
      expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'failed'])
      expectActor(entries, operatorLogin.username)
    } finally {
      await withClient(cloneAdmin(), (c) =>
        c.query(`grant insert on dbos.workflow_status to ${writeRole()}`),
      )
    }
  })

  test('a canceled and a pending workflow can both be forked, because Fork applies in any state', async ({
    page,
  }) => {
    await activate(operatorLogin, connectionId)
    const canceled = sourceWorkflow('TypeScript', 'sleeps_for_a_day', 'CANCELLED')
    const pending = sourceWorkflow('TypeScript', 'waits_for_message', 'PENDING')
    await signIn(page, operatorLogin)
    for (const id of [canceled, pending]) {
      const selected = await openPane(page, id)
      await expect(selected.locator('[data-action="fork"]')).toBeEnabled()
      const before = await rowOf(cloneAdmin(), id)
      const newId = await forkThroughThePane(selected)
      expect((await rowOf(cloneAdmin(), id))?.status).toBe(before?.status)
      expect((await rowOf(cloneAdmin(), newId))?.forked_from).toBe(id)
    }
  })
})

test.describe('with an executor, on the live database', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(!stack.executors, 'FIXTURE_EXECUTORS=none: no executor is running')
    test.skip(fixture.schemaVersion < 126, 'actions need DBOS schema 126 or newer')
  })

  for (const language of languages) {
    test(`a ${language} fork runs only the steps from the chosen one on, and the copied steps are not run again`, async ({
      page,
    }) => {
      await activate(liveLogin, liveConnectionId)
      const id = await enqueueCounted(language)
      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      expect(await countedRuns(id)).toEqual({ a: 1, b: 1, c: 1 })
      const steps = await stepsOf(fixture.readOnlyUrl, id)
      expect(steps.length).toBe(3)
      const third = steps[2]
      if (third === undefined) throw new Error(`${id} has fewer than three steps`)

      await signIn(page, liveLogin)
      const selected = await openPane(page, id)
      const newId = await forkThroughThePane(selected, { startStep: third })

      expect(await pollStatus(fixture, newId, 'SUCCESS', 60_000)).toBe('SUCCESS')
      expect(await countedRuns(newId)).toEqual({ a: 0, b: 0, c: 1 })
      expect(await countedRuns(id)).toEqual({ a: 1, b: 1, c: 1 })
      expect(await stepsOf(fixture.readOnlyUrl, newId)).toEqual(steps)
      expect(await stepsOf(fixture.readOnlyUrl, id)).toEqual(steps)
      expect((await rowOf(fixture.readOnlyUrl, id))?.status).toBe('SUCCESS')
      expect((await rowOf(fixture.readOnlyUrl, newId))?.forked_from).toBe(id)
    })

    test(`a ${language} fork from the first step runs every step again under a new id`, async ({
      page,
    }) => {
      await activate(liveLogin, liveConnectionId)
      const id = await enqueueCounted(language)
      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      const steps = await stepsOf(fixture.readOnlyUrl, id)
      const first = steps[0]
      if (first === undefined) throw new Error(`${id} has no steps`)

      await signIn(page, liveLogin)
      const selected = await openPane(page, id)
      const newId = await forkThroughThePane(selected, { startStep: first })

      await waitFor(
        () => countedRuns(newId),
        (runs) => runs.a === 1 && runs.b === 1 && runs.c === 1,
        'every step of the fork running',
      )
      expect(await pollStatus(fixture, newId, 'SUCCESS', 60_000)).toBe('SUCCESS')
      expect(await countedRuns(id)).toEqual({ a: 1, b: 1, c: 1 })
    })

    test(`a ${language} fork on a version no executor runs stays enqueued and the hint appears in the form and after`, async ({
      page,
    }) => {
      await activate(liveLogin, liveConnectionId)
      const id = await enqueueCounted(language)
      expect(await pollStatus(fixture, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
      const version = `nobody-runs-${tag}-${language.toLowerCase()}`

      await signIn(page, liveLogin)
      const selected = await openPane(page, id)
      await selected.locator('[data-action="fork"]').click()
      const confirm = selected.locator('[data-confirm="fork"]')
      await expect(confirm.locator('[data-affected]')).toBeVisible()
      await expect(confirm.locator('[data-slot="enqueued-hint"]')).toBeAttached()
      await expect(confirm.locator('[data-executor-hint]')).toHaveCount(0)
      await confirm.locator('[data-fork-version]').fill(version)
      await expect(confirm.locator('[data-executor-hint="none_seen"]')).toContainText(version)
      await confirm.getByRole('button', { name: 'Confirm: fork from the beginning' }).click()

      const done = selected.locator('[data-forked]')
      await expect(done).toContainText('Forked')
      const newId = await done.getAttribute('data-forked')
      if (newId === null) throw new Error('no new id was shown')
      const hint = done.locator('[data-executor-hint="none_seen"]')
      await expect(hint).toContainText(version)
      await expect(hint).toContainText('may wait until one starts')
      expect(await pollStatus(fixture, newId, 'SUCCESS', 8_000)).toBe('ENQUEUED')
      expect((await rowOf(fixture.readOnlyUrl, newId))?.application_version).toBe(version)
    })
  }
})

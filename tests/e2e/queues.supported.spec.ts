import { randomBytes, randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { pgIndependent } from './spec-set.ts'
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
const clone = `que_${tag}`
const connectionName = `queues-${tag}`
const operatorLogin = { username: `queues-operator-${tag}`, password: `operator-password-${tag}` }
const viewerLogin = { username: `queues-viewer-${tag}`, password: `viewer-password-${tag}` }
const rows = '[data-queue-name]'
const refreshSeconds = 2
const fixtureQueues = ['py-bulk', 'py-orders', 'py-reports', 'ts-bulk', 'ts-orders', 'ts-reports']

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)
const row = (page: Page, name: string) => page.locator(`[data-queue-name="${name}"]`)
const cell = (page: Page, name: string, column: string) =>
  row(page, name).locator(`[data-column="${column}"]`)

type Stored = {
  name: string
  concurrency: number | null
  worker_concurrency: number | null
  rate_limit_max: number | null
  rate_limit_period_sec: number | null
  partition_concurrency: number | null
  polling_interval_sec: number
  application_name: string | null
}

type Depth = { queue_name: string; status: string; total: number }

const stored = () =>
  query<Stored>(
    adminFor(clone),
    `select name, concurrency, worker_concurrency, rate_limit_max, rate_limit_period_sec,
            partition_concurrency, polling_interval_sec, application_name
       from dbos.queues order by name`,
  )

const depths = () =>
  query<Depth>(
    adminFor(clone),
    `select queue_name, status, count(*)::int as total
       from dbos.workflow_status
      where status in ('ENQUEUED', 'PENDING') and queue_name is not null
      group by queue_name, status`,
  )

const depthOf = (all: readonly Depth[], queue: string, status: string) =>
  all.find((d) => d.queue_name === queue && d.status === status)?.total ?? 0

const limitText = (value: number | null) => (value === null ? 'no limit' : String(value))
const rateText = (max: number | null, period: number | null) =>
  max === null || period === null ? 'no limit' : `${max} per ${period} s`
const pollingText = (seconds: number) => (seconds < 1 ? `${seconds * 1000} ms` : `${seconds} s`)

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

const auditFor = (target: string, action: string) =>
  query<Audit>(
    fixture.storeUrl,
    `select actor, actor_role, action, connection_name, target_ids, parameters, outcome, message
       from audit_log where $1 = any(target_ids) and action = $2 order by id`,
    [target, action],
  )

async function signIn(page: Page, who: { username: string; password: string }) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

async function activate(who: { username: string; password: string }): Promise<Signed> {
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  const signed = await signInApi(uiBase, who)
  const active = await api(signed, 'PUT', '/api/active-connection', { id: connectionId })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
  return signed
}

type Seen = { at: number; background: boolean }

async function fastRefresh(page: Page): Promise<Seen[]> {
  const seen: Seen[] = []
  await page.route('**/api/queues', async (route) => {
    seen.push({
      at: Date.now(),
      background: route.request().headers()['x-background-poll'] === '1',
    })
    const response = await route.fetch({
      url: route.request().url().replace('.localhost', ''),
    })
    const body = await response.json()
    await route.fulfill({ response, json: { ...body, refreshSeconds } })
  })
  return seen
}

async function setVisibility(page: Page, state: 'hidden' | 'visible') {
  await page.evaluate((next) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => next })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => next === 'hidden' })
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  }, state)
}

const uniqueQueue = (prefix: string) => `${prefix}-${randomBytes(3).toString('hex')}`

async function registerThroughApi(
  signed: Signed,
  name: string,
  extra: Record<string, unknown> = {},
) {
  const reply = await api(signed, 'POST', '/api/queue-actions/register', {
    name,
    expectedCount: 1,
    ...extra,
  })
  if (reply.status !== 200) throw new Error(`the queue was not registered: ${reply.text}`)
}

async function enqueueThroughApi(signed: Signed, queue: string, count: number) {
  for (let index = 0; index < count; index++) {
    const reply = await api(signed, 'POST', '/api/workflow-actions/enqueue', {
      connectionId,
      workflowName: 'nobody_runs_this',
      queueName: queue,
      arguments: '[]',
      requestId: randomUUID(),
      expectedCount: 1,
    })
    if (reply.status !== 200) throw new Error(`the workflow was not enqueued: ${reply.text}`)
  }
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
    [operatorLogin, 'operator'],
    [viewerLogin, 'viewer'],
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
  const active = await api(admin, 'PUT', '/api/active-connection', { id: connectionId })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
})

test.afterAll(async () => {
  if (connectionId !== '') await api(admin, 'DELETE', `/api/connections/${connectionId}`)
  await withClient(stack.adminUrl, (c) =>
    c.query(`drop database if exists "${clone}" with (force)`),
  )
})

test.use({ viewport: { width: 1440, height: 900 } })

test.describe('the queues screen, which reads on every supported schema', () => {
  test.describe.configure({ mode: 'serial' })

  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'wait' })
  })

  test('lists the queues of both languages with their stored configuration and their live depth', async ({
    page,
  }) => {
    const queues = await stored()
    expect(queues.map((q) => q.name)).toEqual(expect.arrayContaining(fixtureQueues))
    const all = await depths()
    const known = new Set(queues.map((q) => q.name))
    const unregistered = [...new Set(all.map((d) => d.queue_name))].filter((n) => !known.has(n))
    await signIn(page, stack.uiAdmin)
    await page.goto('/queues')
    await expect(page.locator(rows)).toHaveCount(queues.length + unregistered.length)
    await expect(page.locator('[data-total]')).toHaveAttribute(
      'data-total',
      String(queues.length + unregistered.length),
    )
    for (const queue of queues) {
      await expect(cell(page, queue.name, 'concurrency')).toHaveText(limitText(queue.concurrency))
      await expect(cell(page, queue.name, 'worker-concurrency')).toHaveText(
        limitText(queue.worker_concurrency),
      )
      await expect(cell(page, queue.name, 'rate-limit')).toHaveText(
        rateText(queue.rate_limit_max, queue.rate_limit_period_sec),
      )
      await expect(cell(page, queue.name, 'polling')).toHaveText(
        pollingText(queue.polling_interval_sec),
      )
      await expect(cell(page, queue.name, 'enqueued')).toHaveText(
        String(depthOf(all, queue.name, 'ENQUEUED')),
      )
      await expect(cell(page, queue.name, 'pending')).toHaveText(
        String(depthOf(all, queue.name, 'PENDING')),
      )
      await expect(cell(page, queue.name, 'partitioning')).toHaveAttribute(
        'data-partitioned',
        String(queue.partition_concurrency !== null),
      )
    }
    for (const name of unregistered) {
      await expect(row(page, name).locator('[data-queue-state="not-registered"]')).toHaveText(
        'Not registered',
      )
      await expect(cell(page, name, 'enqueued')).toHaveText(String(depthOf(all, name, 'ENQUEUED')))
    }
  })

  test('shows the application a queue is bound to when the data says so, and not bound otherwise', async ({
    page,
  }) => {
    const bound = `bound-app-${tag}`
    await withClient(adminFor(clone), (c) =>
      c.query('update dbos.queues set application_name = $1 where name = $2', [bound, 'ts-orders']),
    )
    const queues = await stored()
    await signIn(page, stack.uiAdmin)
    await page.goto('/queues')
    await expect(cell(page, 'ts-orders', 'application')).toHaveText(bound)
    for (const queue of queues.filter((q) => q.name !== 'ts-orders')) {
      await expect(cell(page, queue.name, 'application')).toHaveText(
        queue.application_name ?? 'not bound',
      )
    }
  })

  test('at 390 px keeps the page from scrolling sideways and every row action on screen', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await signIn(page, stack.uiAdmin)
    await page.goto('/queues')
    await expect(page.locator('[data-queue-name]').first()).toBeVisible()
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(overflow).toBeLessThanOrEqual(0)
    for (const button of await page.locator('[data-queue-enqueue], [data-queue-delete]').all()) {
      const box = await button.boundingBox()
      expect(box).not.toBeNull()
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390)
    }
  })

  test('refreshes on its own and stops while the tab is hidden', { tag: pgIndependent }, async ({
    page,
  }) => {
    const seen = await fastRefresh(page)
    await signIn(page, stack.uiAdmin)
    await page.goto('/queues')
    await expect(row(page, 'ts-orders')).toBeVisible()
    expect(seen[0]?.background).toBe(false)

    const late = `late-${tag}`
    await withClient(adminFor(clone), (c) =>
      c.query('insert into dbos.queues (name) values ($1)', [late]),
    )
    await expect(row(page, late)).toBeVisible({ timeout: 15_000 })
    expect(seen.slice(1).every((s) => s.background)).toBe(true)
    await expect.poll(() => seen.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(4)
    const gaps = seen.slice(1, 4).map((s, index) => s.at - (seen[index] as Seen).at)
    for (const gap of gaps) {
      expect(gap).toBeGreaterThanOrEqual(refreshSeconds * 1000 - 500)
      expect(gap).toBeLessThanOrEqual(refreshSeconds * 1000 + 2_500)
    }

    await setVisibility(page, 'hidden')
    await page.waitForTimeout(refreshSeconds * 1000 + 1_000)
    const hiddenAt = seen.length
    await page.waitForTimeout(refreshSeconds * 3 * 1000)
    expect(seen.length).toBe(hiddenAt)

    await setVisibility(page, 'visible')
    await expect.poll(() => seen.length, { timeout: 15_000 }).toBeGreaterThan(hiddenAt)
  })
})

test.describe('on a schema 125 database', () => {
  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(fixture.schemaVersion >= 126, 'this check is for the schema 125 fixture')
  })

  test('every queue action says actions need schema 126, and the server refuses register and delete, audited, changing nothing', async ({
    page,
  }) => {
    const reason = `Actions need DBOS schema 126 or newer; this database is at ${fixture.schemaVersion}. Reads still work.`
    const signed = await activate(stack.uiAdmin)
    await signIn(page, stack.uiAdmin)
    await page.goto('/queues')
    await expect(page.locator('[data-queue-register]')).toBeDisabled()
    await expect(page.locator('[data-reason]')).toHaveText([reason])
    for (const queue of fixtureQueues) {
      await expect(page.locator(`[data-queue-enqueue="${queue}"]`)).toBeDisabled()
      await expect(page.locator(`[data-queue-delete="${queue}"]`)).toBeDisabled()
    }
    const before = await stored()
    const name = uniqueQueue('v125')
    const registered = await api(signed, 'POST', '/api/queue-actions/register', {
      name,
      expectedCount: 1,
    })
    expect(registered.status).toBe(409)
    expect(registered.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    const deleted = await api(signed, 'POST', '/api/queue-actions/delete', {
      connectionId,
      name: 'ts-orders',
      expectedCount: 0,
    })
    expect(deleted.status).toBe(409)
    expect(deleted.json).toMatchObject({ error: 'actions_unsupported_schema', message: reason })
    expect(await stored()).toEqual(before)
    expect((await auditFor(name, 'register_queue')).map((e) => e.outcome)).toEqual(['refused'])
    expect((await auditFor('ts-orders', 'delete_queue')).map((e) => e.outcome)).toEqual(['refused'])
  })
})

test.describe('on schema 126 or newer', () => {
  test.describe.configure({ mode: 'serial' })

  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(fixture.schemaVersion < 126, 'actions need DBOS schema 126 or newer')
  })

  test('an operator enqueues onto a queue from its row with the queue filled in, and cannot register or delete', async ({
    page,
  }) => {
    await activate(operatorLogin)
    await signIn(page, operatorLogin)
    await page.goto('/queues')
    await expect(page.locator('[data-queue-register]')).toBeDisabled()
    await expect(page.locator('[data-queue-delete="ts-orders"]')).toBeDisabled()
    await expect(page.locator('[data-queue-reasons]')).toContainText(
      'Register queue needs the admin role; you are signed in as operator.',
    )
    await expect(page.locator('[data-queue-reasons]')).toContainText(
      'Delete queue needs the admin role; you are signed in as operator.',
    )
    const before = depthOf(await depths(), 'ts-orders', 'ENQUEUED')
    await page.locator('[data-queue-enqueue="ts-orders"]').click()
    const form = page.locator('[data-confirm="enqueue"]')
    await expect(form.locator('[data-enqueue-queue]')).toHaveValue('ts-orders')
    await form.locator('[data-enqueue-name]').fill('process_order')
    await form.locator('[data-enqueue-arguments]').fill('[7]')
    await form.getByRole('button', { name: 'Confirm: enqueue process_order' }).click()
    const done = page.locator('[data-enqueued]')
    await expect(done).toContainText('Enqueued process_order on queue ts-orders')
    const id = await done.getAttribute('data-enqueued')
    if (id === null) throw new Error('the enqueue notice carries no new workflow id')
    const placed = await query<{ queue_name: string; status: string }>(
      adminFor(clone),
      'select queue_name, status from dbos.workflow_status where workflow_uuid = $1',
      [id],
    )
    expect(placed).toEqual([{ queue_name: 'ts-orders', status: 'ENQUEUED' }])
    await expect(cell(page, 'ts-orders', 'enqueued')).toHaveText(String(before + 1))
  })

  test('an admin registers a queue with every limit, and it is stored and shown as the client stores it', async ({
    page,
  }) => {
    const name = uniqueQueue('reg')
    await activate(stack.uiAdmin)
    await signIn(page, stack.uiAdmin)
    await page.goto('/queues')
    await page.locator('[data-queue-register]').click()
    const form = page.locator('[data-confirm="register-queue"]')
    await form.locator('[data-register-name]').fill(name)
    await form.locator('[data-register-concurrency]').fill('10')
    await form.locator('[data-register-worker-concurrency]').fill('5')
    await form.locator('[data-register-rate-limit-count]').fill('100')
    await form.locator('[data-register-rate-limit-period]').fill('60')
    await form.locator('[data-register-polling]').fill('250')
    await form.locator('[data-register-partition-concurrency]').fill('4')
    await expect(form.locator('[data-register-preview]')).toContainText('partitioned')
    await form.getByRole('button', { name: `Confirm: register queue ${name}` }).click()
    await expect(page.locator(`[data-registered="${name}"]`)).toContainText(
      `Registered the queue ${name}.`,
    )
    await expect(cell(page, name, 'concurrency')).toHaveText('10')
    await expect(cell(page, name, 'worker-concurrency')).toHaveText('5')
    await expect(cell(page, name, 'rate-limit')).toHaveText('100 per 60 s')
    await expect(cell(page, name, 'polling')).toHaveText('250 ms')
    await expect(cell(page, name, 'partitioning')).toHaveAttribute('data-partitioned', 'true')
    await expect(cell(page, name, 'partitioning')).toContainText('Partitioned')
    await expect(cell(page, name, 'partitioning')).toContainText('Concurrency per partition: 4')
    await expect(cell(page, name, 'application')).toHaveText('not bound')
    const [saved] = await query<Stored & { priority_enabled: boolean }>(
      adminFor(clone),
      `select name, concurrency, worker_concurrency, rate_limit_max, rate_limit_period_sec,
              partition_concurrency, polling_interval_sec, application_name
         from dbos.queues where name = $1`,
      [name],
    )
    expect(saved).toEqual({
      name,
      concurrency: 10,
      worker_concurrency: 5,
      rate_limit_max: 100,
      rate_limit_period_sec: 60,
      partition_concurrency: 4,
      polling_interval_sec: 0.25,
      application_name: null,
    })
    const entries = await auditFor(name, 'register_queue')
    expect(entries.map((e) => e.outcome)).toEqual(['attempted', 'succeeded'])
    expect(entries[1]).toMatchObject({
      actor: stack.uiAdmin.username,
      actor_role: 'admin',
      connection_name: connectionName,
      target_ids: [name],
      parameters: { name, concurrency: 10, partitionConcurrency: 4, minPollingIntervalMs: 250 },
    })
  })

  test('the register form shows why a set of limits cannot be registered and keeps the button off', async ({
    page,
  }) => {
    await activate(stack.uiAdmin)
    await signIn(page, stack.uiAdmin)
    await page.goto('/queues')
    await page.locator('[data-queue-register]').click()
    const form = page.locator('[data-confirm="register-queue"]')
    await form.locator('[data-register-name]').fill(uniqueQueue('bad'))
    await form.locator('[data-register-concurrency]').fill('2')
    await form.locator('[data-register-worker-concurrency]').fill('3')
    await expect(form.locator('[data-register-problem]')).toContainText(
      'Concurrency must be at least worker concurrency',
    )
    await expect(form.locator('[data-confirm-action="register-queue"]')).toBeDisabled()
  })

  test('registering a name that already exists is refused and leaves its settings alone', async ({
    page,
  }) => {
    const [existing] = await stored()
    if (existing === undefined) throw new Error('the fixture has no queue')
    await activate(stack.uiAdmin)
    await signIn(page, stack.uiAdmin)
    await page.goto('/queues')
    await page.locator('[data-queue-register]').click()
    const form = page.locator('[data-confirm="register-queue"]')
    await form.locator('[data-register-name]').fill(existing.name)
    await form.locator('[data-register-concurrency]').fill('999')
    await form.getByRole('button', { name: `Confirm: register queue ${existing.name}` }).click()
    await expect(form.locator('[data-action-error]')).toContainText(
      `A queue named ${existing.name} is already registered`,
    )
    const after = (await stored()).find((q) => q.name === existing.name)
    expect(after).toEqual(existing)
  })

  test('an admin deletes a queue after seeing how many workflows wait on it, and the count is checked again when confirming', async ({
    page,
  }) => {
    const name = uniqueQueue('del')
    const signed = await activate(stack.uiAdmin)
    await registerThroughApi(signed, name)
    await enqueueThroughApi(signed, name, 2)
    await signIn(page, stack.uiAdmin)
    await page.goto('/queues')
    await expect(cell(page, name, 'enqueued')).toHaveText('2')
    await page.locator(`[data-queue-delete="${name}"]`).click()
    const confirm = page.locator('[data-confirm="delete-queue"]')
    await expect(confirm.locator('[data-waiting]')).toHaveAttribute('data-waiting', '2')
    await expect(confirm).toContainText('2 workflows')
    await expect(confirm).toContainText('2 enqueued, 0 pending')

    await enqueueThroughApi(signed, name, 1)
    await confirm.getByRole('button', { name: `Confirm: permanently delete queue ${name}` }).click()
    await expect(confirm.locator('[data-action-error="count_changed"]')).toContainText(
      'Nothing was deleted',
    )
    await expect(confirm.locator('[data-waiting]')).toHaveAttribute('data-waiting', '3')
    expect((await stored()).some((q) => q.name === name)).toBe(true)

    await confirm.getByRole('button', { name: `Confirm: permanently delete queue ${name}` }).click()
    await expect(page.locator(`[data-deleted="${name}"]`)).toContainText(
      `Deleted the queue ${name}, which had 3 waiting workflows.`,
    )
    expect((await stored()).some((q) => q.name === name)).toBe(false)
    await expect(row(page, name).locator('[data-queue-state="not-registered"]')).toBeVisible()
    await expect(cell(page, name, 'enqueued')).toHaveText('3')
    await expect(page.locator(`[data-queue-delete="${name}"]`)).toBeDisabled()
    const entries = await auditFor(name, 'delete_queue')
    expect(entries.map((e) => e.outcome)).toEqual(['refused', 'attempted', 'succeeded'])
    expect(entries[2]).toMatchObject({
      actor: stack.uiAdmin.username,
      connection_name: connectionName,
      parameters: { name, expectedCount: 3, enqueued: 3, pending: 0, waiting: 3 },
    })
  })

  test('deleting a queue with nothing waiting says so', async ({ page }) => {
    const name = uniqueQueue('empty')
    const signed = await activate(stack.uiAdmin)
    await registerThroughApi(signed, name)
    await signIn(page, stack.uiAdmin)
    await page.goto('/queues')
    await page.locator(`[data-queue-delete="${name}"]`).click()
    const confirm = page.locator('[data-confirm="delete-queue"]')
    await expect(confirm.locator('[data-waiting]')).toHaveAttribute('data-waiting', '0')
    await expect(confirm).toContainText('No workflows')
    await confirm.getByRole('button', { name: `Confirm: permanently delete queue ${name}` }).click()
    await expect(page.locator(`[data-deleted="${name}"]`)).toBeVisible()
    await expect(row(page, name)).toHaveCount(0)
  })

  test('a viewer sees every action disabled with its reason, and the server refuses each, audited', async ({
    page,
  }) => {
    const signed = await activate(viewerLogin)
    await signIn(page, viewerLogin)
    await page.goto('/queues')
    await expect(page.locator('[data-queue-register]')).toBeDisabled()
    await expect(page.locator('[data-queue-enqueue="ts-orders"]')).toBeDisabled()
    await expect(page.locator('[data-queue-delete="ts-orders"]')).toBeDisabled()
    await expect(page.locator('[data-reason]')).toHaveCount(3)
    const name = uniqueQueue('viewer')
    const registered = await api(signed, 'POST', '/api/queue-actions/register', {
      name,
      expectedCount: 1,
    })
    expect(registered.status).toBe(403)
    const deleted = await api(signed, 'POST', '/api/queue-actions/delete', {
      connectionId,
      name: 'ts-orders',
      expectedCount: 0,
    })
    expect(deleted.status).toBe(403)
    const count = await api(signed, 'GET', '/api/queue-actions/delete-scope?name=ts-orders')
    expect(count.status).toBe(403)
    expect((await stored()).some((q) => q.name === name)).toBe(false)
    expect((await auditFor(name, 'register_queue')).map((e) => e.outcome)).toEqual(['refused'])
  })
})

import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import {
  enterPhase,
  expectPhasesWithinBudget,
  installProbeOnLoad,
  loadedRunnerRetries,
} from './frame-probe.ts'
import { api, loadStack, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wfl_${tag}`
const connectionName = `workflow-load-${tag}`
const total = 1000
const budgetMs = 250
const eventsWorkflow = `wfload-${tag}-00001`

// Same rule as the schedule list: the failing frames on a loaded runner are other scripts (document.onclick, MessagePort.onmessage), so a stall counts only if it repeats on all three attempts (#232).
test.describe.configure({ retries: loadedRunnerRetries })

let fixture: FixtureHandle
let admin: Awaited<ReturnType<typeof signInApi>>
let connectionId = ''

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

async function signIn(page: Page) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

test.beforeAll(async () => {
  const id = test.info().project.name.replace(/^ui-supported-/, '')
  const found = stack.fixtures.find((f) => f.id === id)
  if (found === undefined) throw new Error(`the stack has no fixture ${id}`)
  fixture = found
  await withClient(stack.adminUrl, (c) =>
    c.query(`create database "${clone}" template "${fixture.frozenDatabase}"`),
  )
  const now = Date.now()
  await withClient(adminFor(clone), (c) =>
    c.query(
      `insert into dbos.workflow_status
         (workflow_uuid, status, name, application_version, application_name, executor_id,
          created_at, updated_at)
       select 'wfload-${tag}-' || lpad(n::text, 5, '0'), 'SUCCESS', 'load.report', 'load-v1',
              'load-app', 'load-exec', $1::bigint - n * 1000, $1::bigint - n * 1000
         from generate_series(1, ${total}) as n`,
      [now],
    ),
  )
  await withClient(adminFor(clone), (c) =>
    c.query(
      `insert into dbos.workflow_events (workflow_uuid, key, value, serialization)
       select $1, 'load-' || lpad(n::text, 5, '0'), '{"json":{"progress":' || n || '}}', 'js_superjson'
         from generate_series(1, ${total}) as n`,
      [eventsWorkflow],
    ),
  )
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  admin = await signInApi(uiBase, stack.uiAdmin)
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

test('mounting, loading and leaving 1,000 loaded workflow cards never blocks the page for 250 ms', async ({
  page,
}) => {
  await installProbeOnLoad(page, { phase: 'sign-in', rowSelector: '[data-workflow-id]' })
  const phase = (name: string) => enterPhase(page, name)
  await signIn(page)
  await phase('loading 1,000 workflows')
  await page.goto('/workflows?range=24h')
  const cards = page.locator('[data-workflow-id]')
  const loadMore = page.getByRole('button', { name: 'Load more' })
  await expect(cards.first()).toBeVisible({ timeout: 60_000 })
  for (let i = 0; i < 60; i++) {
    if ((await cards.count()) >= total) break
    if (await loadMore.isVisible()) await loadMore.click()
    await page.waitForTimeout(100)
  }
  await expect(cards).toHaveCount(total, { timeout: 60_000 })
  await phase('leaving the screen')
  // A page-wide role query computes the accessible name of all 1,000 card links, forcing style and layout for each, in a frame that no page script owns; scoping it to the section tabs keeps the probe on the page's own work.
  await page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('link', { name: 'Queues' })
    .click()
  await expect(cards).toHaveCount(0)
  await expect(page).toHaveURL(/\/queues/)
  await page.waitForTimeout(1_000)
  await phase('idle')
  await expectPhasesWithinBudget(page, budgetMs)
})

test('mounting, loading and leaving 1,000 loaded workflow events never blocks the page for 250 ms', async ({
  page,
}) => {
  const rowSelector = '[data-communication-item="event"]'
  await installProbeOnLoad(page, { phase: 'sign-in', rowSelector })
  await signIn(page)
  await enterPhase(page, 'loading 1,000 events')
  await page.goto(`/workflows?range=24h&workflow=${eventsWorkflow}`)
  await page.getByRole('tab', { name: 'Events and streams' }).click()
  const events = page.locator(rowSelector)
  for (let mounted = 200; mounted < total; mounted += 200) {
    await expect(events).toHaveCount(mounted, { timeout: 60_000 })
    await page.locator('[data-communication-more="events"]').click()
  }
  await expect(events).toHaveCount(total, { timeout: 60_000 })
  await enterPhase(page, 'leaving the screen')
  await page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('link', { name: 'Queues' })
    .click()
  await expect(events).toHaveCount(0)
  await expect(page).toHaveURL(/\/queues/)
  await page.waitForTimeout(1_000)
  await enterPhase(page, 'idle')
  await expectPhasesWithinBudget(page, budgetMs)
})

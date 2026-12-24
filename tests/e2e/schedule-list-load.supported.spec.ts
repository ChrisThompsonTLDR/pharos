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
const clone = `schl_${tag}`
const connectionName = `schedule-load-${tag}`
const total = 1000
const budgetMs = 250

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
  await withClient(adminFor(clone), (c) =>
    c.query(
      `insert into dbos.workflow_schedules
         (schedule_id, schedule_name, workflow_name, workflow_class_name, schedule, status, context, application_name, cron_timezone)
       select 'load-' || n, 'load-' || lpad(n::text, 5, '0'), 'nightly_report', '', '0 3 * * *',
              case when n % 2 = 0 then 'ACTIVE' else 'PAUSED' end,
              case when n % 3 = 0 then 'gAJ9' else '{"json":{"n":' || n || '},"__dbos_serializer":"superjson"}' end,
              'load-app', 'UTC'
         from generate_series(1, ${total}) as n`,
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

test.describe('on schema 126 or newer', () => {
  test.describe.configure({ retries: loadedRunnerRetries })

  test.beforeEach(({ baseURL: _baseURL }) => {
    test.skip(fixture.schemaVersion < 126, 'the row controls are the heavy part, on schema 126+')
  })

  test('mounting, refreshing and leaving a 1,000 schedule table never blocks the page for 250 ms', async ({
    page,
  }) => {
    await installProbeOnLoad(page, { phase: 'sign-in', rowSelector: '[data-schedule-name]' })
    await page.route('**/api/schedules', async (route) => {
      const response = await route.fetch({ url: route.request().url().replace('.localhost', '') })
      const body = await response.json()
      await route.fulfill({ response, json: { ...body, refreshSeconds: 2 } })
    })
    const phase = (name: string) => enterPhase(page, name)
    await signIn(page)
    await phase('mounting 1,000 rows')
    await page.goto('/schedules')
    await phase('mounting 1,000 rows')
    await expect(page.locator('[data-schedule-name]')).toHaveCount(total, { timeout: 60_000 })
    await phase('two background refreshes')
    const refreshed = () =>
      page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/schedules') &&
          response.request().headers()['x-background-poll'] === '1',
      )
    await refreshed()
    await refreshed()
    await page.waitForTimeout(1_000)
    await phase('opening a confirmation')
    await page.locator('[data-schedule-name="load-00002"] [data-schedule-action="pause"]').click()
    await expect(page.locator('[data-confirm="pause"]')).toBeVisible()
    await phase('leaving the screen')
    await page.getByRole('link', { name: 'Workflows' }).click()
    await expect(page.locator('[data-schedule-name]')).toHaveCount(0)
    await expect(page).toHaveURL(/\/workflows$/)
    await expect(page.locator('#workflows-heading')).toBeVisible()
    await page.waitForTimeout(1_000)
    await phase('idle')
    await expectPhasesWithinBudget(page, budgetMs)
  })
})

import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { signIn } from './screen-data.ts'
import {
  api,
  loadStack,
  query,
  type Signed,
  signInApi,
  urlWithDatabase,
  withClient,
} from './support.ts'

/*
 * Takes the screenshots on the product's home page (site/). It is a manual job, not a test: the
 * PNGs are the output. It runs only when PHAROS_SCREENSHOT_DIR is set (the workflow
 * .gitea/workflows/screenshots.yml sets it), so every other harness run skips it. The data is the
 * newest supported fixture's own database (real Python and TypeScript DBOS applications ran
 * against it), copied, with its times moved to the present, so no private database is involved.
 */
const outputDir = process.env.PHAROS_SCREENSHOT_DIR ?? ''
const stack = loadStack()
const fixture = stack.fixtures.find((f) => f.id === stack.authFixtureId)
if (fixture === undefined) throw new Error('the stack has no auth fixture')
const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
const hostRules = (() => {
  const { hostname } = new URL(fixture.uiUrl)
  return `MAP ${hostname} ${hostname.replace(/\.localhost$/, '')}`
})()

test.use({
  baseURL: fixture.uiUrl,
  launchOptions: { args: [`--host-resolver-rules=${hostRules}`] },
  timezoneId: 'UTC',
  locale: 'en-US',
})

const tag = randomBytes(4).toString('hex')
const clone = `shots_${tag}`
const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

let admin: Signed
let connectionId = ''
let selectedWorkflow = ''

test.describe('marketing screenshots', () => {
  test.skip(outputDir === '', 'set PHAROS_SCREENSHOT_DIR to take the marketing screenshots')
  test.describe.configure({ mode: 'serial' })

  test.beforeAll(async () => {
    mkdirSync(outputDir, { recursive: true })
    await withClient(stack.adminUrl, (c) =>
      c.query(`create database "${clone}" template "${fixture.frozenDatabase}"`),
    )
    await withClient(adminFor(clone), async (c) => {
      const newest = await c.query<{ newest: string }>(
        'select max(created_at)::text as newest from dbos.workflow_status',
      )
      const delta = Date.now() - 90_000 - Number(newest.rows[0]?.newest)
      if (!Number.isFinite(delta)) throw new Error('the fixture database holds no workflow')
      await c.query(
        `update dbos.workflow_status set created_at = created_at + $1, updated_at = updated_at + $1,
           started_at_epoch_ms = started_at_epoch_ms + $1, completed_at = completed_at + $1`,
        [delta],
      )
      await c.query(
        `update dbos.operation_outputs set started_at_epoch_ms = started_at_epoch_ms + $1,
           completed_at_epoch_ms = completed_at_epoch_ms + $1`,
        [delta],
      )
    })
    const chosen = await query<{ workflow_uuid: string }>(
      adminFor(clone),
      `select s.workflow_uuid from dbos.workflow_status s
        where s.status = 'SUCCESS' and s.name = 'process_order' and s.application_name = $1
          and 3 <= (select count(*) from dbos.operation_outputs o where o.workflow_uuid = s.workflow_uuid)
          and not exists (select 1 from dbos.operation_outputs o
                           where o.workflow_uuid = s.workflow_uuid and o.error is not null)
        order by s.created_at desc limit 1`,
      [fixture.pythonApp.name],
    )
    const id = chosen[0]?.workflow_uuid
    if (id === undefined) throw new Error('the fixture has no finished process_order with steps')
    selectedWorkflow = id

    admin = await signInApi(uiBase, stack.uiAdmin)
    const saved = await api(admin, 'POST', '/api/connections', {
      name: 'Orders and billing (fixture)',
      readUrl: urlWithDatabase(fixture.frozenReadOnlyUrl, clone),
      writeUrl: urlWithDatabase(fixture.frozenWriteUrl, clone),
    })
    if (saved.status !== 201) throw new Error(`the connection was not saved: ${saved.text}`)
    connectionId = String(saved.json.id)
    const active = await api(admin, 'PUT', '/api/active-connection', { id: connectionId })
    if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)

    // Real audit entries: cancel the two workflows that wait for a message, one per application.
    for (const app of [fixture.pythonApp.name, fixture.typescriptApp.name]) {
      const waiting = await query<{ workflow_uuid: string }>(
        adminFor(clone),
        `select workflow_uuid from dbos.workflow_status
          where application_name = $1 and status = 'PENDING' and name = 'waits_for_message'
          order by created_at desc limit 1`,
        [app],
      )
      const id = waiting[0]?.workflow_uuid
      if (id === undefined) throw new Error(`the ${app} fixture has no pending waits_for_message`)
      const seen = await api(
        admin,
        'GET',
        `/api/workflow-actions/cancel-scope?id=${encodeURIComponent(id)}`,
      )
      const cancelled = await api(admin, 'POST', '/api/workflow-actions/cancel', {
        id,
        expectedCount: 1,
        scope: String(seen.json.scope),
      })
      if (cancelled.status !== 200) throw new Error(`the cancel was refused: ${cancelled.text}`)
    }
  })

  test.afterAll(async () => {
    if (connectionId !== '') await api(admin, 'DELETE', `/api/connections/${connectionId}`)
    await withClient(stack.adminUrl, (c) =>
      c.query(`drop database if exists "${clone}" with (force)`),
    )
  })

  async function settle(page: Page) {
    await page.waitForLoadState('networkidle')
    await expect(page.locator('[role="alert"]')).toHaveCount(0)
    // Let the charts and the poll finish their first draw before the shot.
    await page.waitForTimeout(1500)
  }

  const shots = [
    {
      name: 'workflows',
      route: () => `/workflows?workflow=${encodeURIComponent(selectedWorkflow)}`,
      ready: async (page: Page) => {
        await expect(page.locator('[data-workflow-id]').first()).toBeVisible()
        const tab = page.getByRole('tab', { name: 'Timeline' })
        await expect(tab).toBeVisible()
        await tab.click()
        await expect(tab).toHaveAttribute('aria-selected', 'true')
      },
    },
    {
      name: 'queues',
      route: () => '/queues',
      ready: async (page: Page) => {
        await expect(page.locator('[data-queue-name]').first()).toBeVisible()
      },
    },
    {
      name: 'schedules',
      route: () => '/schedules',
      ready: async (page: Page) => {
        await expect(page.locator('[data-schedule-name]').first()).toBeVisible()
      },
    },
    {
      name: 'overview',
      route: () => '/',
      ready: async (page: Page) => {
        await expect(page.locator('h1').first()).toBeVisible()
      },
    },
    {
      name: 'audit-log',
      route: () => '/audit-log',
      ready: async (page: Page) => {
        await expect(page.locator('h1').first()).toBeVisible()
        await expect(page.getByText('cancel').first()).toBeVisible()
      },
    },
  ]

  for (const scheme of ['light', 'dark'] as const) {
    test.describe(`${scheme} theme`, () => {
      test.use({ colorScheme: scheme, viewport: { width: 1440, height: 900 } })

      for (const shot of shots) {
        test(`${shot.name} at 1440 px`, async ({ page }) => {
          await signIn(page)
          await page.goto(shot.route())
          await shot.ready(page)
          await settle(page)
          await page.screenshot({ path: join(outputDir, `${shot.name}-${scheme}-1440.png`) })
        })
      }
    })
  }

  test.describe('phone', () => {
    for (const scheme of ['light', 'dark'] as const) {
      test.describe(`${scheme} theme`, () => {
        test.use({
          colorScheme: scheme,
          viewport: { width: 390, height: 844 },
          deviceScaleFactor: 2,
        })

        test(`workflow list at 390 px`, async ({ page }) => {
          await signIn(page)
          await page.goto('/workflows')
          await expect(page.locator('[data-workflow-id]').first()).toBeVisible()
          await settle(page)
          await page.screenshot({ path: join(outputDir, `workflows-${scheme}-390.png`) })
        })
      })
    }
  })
})

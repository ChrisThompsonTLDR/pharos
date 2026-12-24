import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { pgIndependent } from './spec-set.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `sch_${tag}`
const connectionName = `schedules-${tag}`
const rows = '[data-schedule-name]'
const refreshSeconds = 2

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

type Stored = { name: string; workflow: string; cron: string; queue: string | null; bytes: number }

async function stored(): Promise<Stored[]> {
  return withClient(adminFor(clone), async (c) => {
    const result = await c.query<{
      schedule_name: string
      workflow_name: string
      schedule: string
      queue_name: string | null
      bytes: number
    }>(
      `select schedule_name, workflow_name, schedule, queue_name, octet_length(context)::int as bytes
         from dbos.workflow_schedules order by schedule_name`,
    )
    return result.rows.map((r) => ({
      name: r.schedule_name,
      workflow: r.workflow_name,
      cron: r.schedule,
      queue: r.queue_name,
      bytes: r.bytes,
    }))
  })
}

async function signIn(page: Page) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

type Seen = { at: number; background: boolean }

async function fastRefresh(page: Page): Promise<Seen[]> {
  const seen: Seen[] = []
  await page.route('**/api/schedules', async (route) => {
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

test.describe('the schedules screen', () => {
  test.describe.configure({ mode: 'serial' })

  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'wait' })
  })

  test('lists the Python and the TypeScript schedule together with their stored values and context format and size', async ({
    page,
  }) => {
    const expected = await stored()
    expect(expected.map((s) => s.name)).toEqual(['billing-nightly-report', 'orders-nightly-report'])
    await signIn(page)
    await page.goto('/schedules')
    await expect(page.locator(rows)).toHaveCount(2)
    await expect(page.locator('[data-total]')).toHaveAttribute('data-total', '2')
    const formats: Record<string, string> = {
      'billing-nightly-report': 'JSON text (superjson)',
      'orders-nightly-report': 'Pickle (Python), not decoded',
    }
    for (const schedule of expected) {
      const row = page.locator(`[data-schedule-name="${schedule.name}"]`)
      await expect(row).toContainText(schedule.workflow)
      await expect(row.locator('[data-column="cron"]')).toHaveText(schedule.cron)
      await expect(row.locator('[data-schedule-state]')).toHaveText('ACTIVE')
      await expect(row.locator('[data-column="queue"]')).toHaveText(schedule.queue ?? 'none')
      await expect(row.locator('[data-column="context-format"]')).toHaveText(
        formats[schedule.name] as string,
      )
      await expect(row.locator('[data-column="context-size"]')).toHaveText(
        `${schedule.bytes.toLocaleString('en-US')} bytes`,
      )
    }
  })

  test('shows a paused schedule as PAUSED with a word and an icon, not by color alone', async ({
    page,
  }) => {
    await withClient(adminFor(clone), (c) =>
      c.query(
        "update dbos.workflow_schedules set status = 'PAUSED' where schedule_name = 'orders-nightly-report'",
      ),
    )
    await signIn(page)
    await page.goto('/schedules')
    const badge = page.locator('[data-schedule-name="orders-nightly-report"] [data-schedule-state]')
    await expect(badge).toHaveText('PAUSED')
    await expect(badge.locator('svg')).toHaveCount(1)
    await expect(
      page.locator('[data-schedule-name="billing-nightly-report"] [data-schedule-state]'),
    ).toHaveText('ACTIVE')
  })

  test('never shows the stored context, only its format and size', async ({ page }) => {
    await signIn(page)
    await page.goto('/schedules')
    await expect(page.locator(rows)).toHaveCount(2)
    const text = await page.locator('body').textContent()
    expect(text).not.toContain('audience')
    const html = await page.content()
    expect(html).not.toContain('audience')
    const body = await api(admin, 'GET', '/api/schedules')
    expect(body.text).not.toContain('audience')
    expect(body.text).not.toContain('__dbos_serializer')
  })

  test('at 390 px keeps the page from scrolling sideways and every row action on screen', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await signIn(page)
    await page.goto('/schedules')
    await expect(page.locator('[data-schedule-name]').first()).toBeVisible()
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(overflow).toBeLessThanOrEqual(0)
    for (const button of await page.locator('[data-schedule-action]').all()) {
      const box = await button.boundingBox()
      expect(box).not.toBeNull()
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390)
    }
  })

  test('at 1280 by 800 px prints each refusal once and fits the page in one screen', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await signIn(page)
    await page.goto('/schedules')
    await expect(page.locator(rows)).toHaveCount(2)
    for (const row of await page.locator(rows).all()) {
      const reasons = await row
        .locator('[data-reason]')
        .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? '').trim()))
      expect(new Set(reasons).size).toBe(reasons.length)
    }
    const tableReasons = await page
      .locator('[data-table-reason]')
      .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? '').trim()))
    expect(new Set(tableReasons).size).toBe(tableReasons.length)
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(
      800,
    )
  })

  test('refreshes on its own and stops while the tab is hidden', { tag: pgIndependent }, async ({
    page,
  }) => {
    const seen = await fastRefresh(page)
    await signIn(page)
    await page.goto('/schedules')
    await expect(page.locator(rows)).toHaveCount(2)
    expect(seen[0]?.background).toBe(false)

    await withClient(adminFor(clone), (c) =>
      c.query(
        `insert into dbos.workflow_schedules (schedule_id, schedule_name, workflow_name, schedule, status, context)
         values ('late-${tag}', 'late-${tag}', 'nightly_report', '*/5 * * * *', 'ACTIVE', '{"late":true}')`,
      ),
    )
    await expect(page.locator(`[data-schedule-name="late-${tag}"]`)).toBeVisible({
      timeout: 15_000,
    })
    expect(seen.slice(1).every((s) => s.background)).toBe(true)

    await setVisibility(page, 'hidden')
    await page.waitForTimeout(refreshSeconds * 1000 + 1_000)
    const hiddenAt = seen.length
    await page.waitForTimeout(refreshSeconds * 3 * 1000)
    expect(seen.length).toBe(hiddenAt)

    await setVisibility(page, 'visible')
    await expect.poll(() => seen.length, { timeout: 15_000 }).toBeGreaterThan(hiddenAt)
  })

  test('shows an empty state, not an error, when the database has no schedules', async ({
    page,
  }) => {
    await fastRefresh(page)
    await signIn(page)
    await page.goto('/schedules')
    await expect(page.locator(rows).first()).toBeVisible()
    await withClient(adminFor(clone), (c) => c.query('delete from dbos.workflow_schedules'))
    await expect(page.locator('[data-state="empty"]')).toContainText('No schedules', {
      timeout: 15_000,
    })
    await expect(page.locator(rows)).toHaveCount(0)
    await expect(page.locator('[data-state="error"]')).toHaveCount(0)
  })
})

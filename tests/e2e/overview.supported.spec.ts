import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { pgIndependent } from './spec-set.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `ovw_${tag}`
const connectionName = `overview-${tag}`

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
let startedAt = 0
let from = 0
let to = 0

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)
const panel = (page: Page, name: string) => page.locator(`[data-panel="${name}"]`)

async function signIn(page: Page) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

async function setVisibility(page: Page, state: 'hidden' | 'visible') {
  await page.evaluate((next) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => next })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => next === 'hidden' })
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  }, state)
}

type Seen = { background: boolean; panel: string }

function recordPanelRequests(page: Page): Seen[] {
  const seen: Seen[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/api/overview/')) {
      seen.push({
        background: request.headers()['x-background-poll'] === '1',
        panel: path.slice('/api/overview/'.length),
      })
    }
  })
  return seen
}

async function sql<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return withClient(adminFor(clone), async (c) => (await c.query(text, params)).rows as T[])
}

test.beforeAll(async () => {
  const id = test.info().project.name.replace(/^ui-supported-/, '')
  const found = stack.fixtures.find((f) => f.id === id)
  if (found === undefined) throw new Error(`the stack has no fixture ${id}`)
  fixture = found
  startedAt = Date.now()
  from = startedAt - 3_600_000
  to = startedAt + 60_000
  await withClient(stack.adminUrl, (c) =>
    c.query(`create database "${clone}" template "${fixture.frozenDatabase}"`),
  )
  const statuses = ['SUCCESS', 'SUCCESS', 'ERROR', 'PENDING', 'ENQUEUED', 'CANCELLED']
  await withClient(adminFor(clone), async (c) => {
    for (let i = 0; i < 40; i++) {
      const status = statuses[i % 6] as string
      const createdAt = startedAt - 30 * 60_000 + i * 40_000
      const queue = status === 'ENQUEUED' || i % 3 === 0 ? `ov-queue-${tag}` : null
      const began =
        queue !== null && status !== 'ENQUEUED' && status !== 'CANCELLED'
          ? createdAt + ((i * 41) % 700)
          : null
      const finished = status === 'SUCCESS' || status === 'ERROR' || status === 'CANCELLED'
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name,
            executor_id, created_at, updated_at, started_at_epoch_ms, completed_at)
         values ($1, $2, $3, $4, 'ov-v1', 'ov-app', 'exec-ov', $5, $5, $6, $7)`,
        [
          `ov-${tag}-${String(i).padStart(3, '0')}`,
          status,
          `ov.${i % 2 === 0 ? 'alpha' : 'beta'}.${tag}`,
          queue,
          createdAt,
          began,
          finished ? (began ?? createdAt) + ((i * 613) % 4_000) + 5 : null,
        ],
      )
    }
  })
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

const custom = () => `/?range=custom&from=${from}&to=${to}`

test.describe('the overview', () => {
  test.describe.configure({ mode: 'serial' })

  test('opens plain counts at 24 hours and the charts and percentiles at 1 hour', async ({
    page,
  }) => {
    await signIn(page)
    await page.goto('/')
    await expect(panel(page, 'counts').locator('[data-range-label]')).toHaveText(
      'in the last 24 hours',
    )
    await expect(panel(page, 'oldest-enqueued').locator('[data-range-label]')).toHaveText(
      'among every workflow still enqueued',
    )
    for (const name of ['rates', 'queue-wait', 'durations']) {
      await expect(panel(page, name).locator('[data-range-label]')).toHaveText('in the last hour')
    }
    await page.getByLabel('Time range').selectOption({ label: 'last 7d' })
    await expect(page).toHaveURL(/range=7d/)
    for (const name of ['counts', 'rates', 'queue-wait', 'durations']) {
      await expect(panel(page, name).locator('[data-range-label]')).toHaveText('in the last 7 days')
    }
  })

  test('moves the charts to 24 hours when 24 hours is picked from the default view', async ({
    page,
  }) => {
    await signIn(page)
    await page.goto('/')
    const header = page.getByLabel('Time range')
    await expect(header).toHaveValue('default')
    await expect(header.locator('option:checked')).toHaveText('panel defaults')
    await expect(panel(page, 'rates').locator('[data-range-label]')).toHaveText('in the last hour')
    await header.selectOption({ label: 'last 24h' })
    await expect(page).toHaveURL(/range=24h/)
    for (const name of ['rates', 'queue-wait', 'durations']) {
      await expect(panel(page, name).locator('[data-range-label]')).toHaveText(
        'in the last 24 hours',
      )
    }
  })

  test('shows status and queue counts equal to a query on the database', async ({ page }) => {
    await signIn(page)
    await page.goto(custom())
    const statuses = await sql<{ status: string; n: string }>(
      'select status, count(*) n from dbos.workflow_status where created_at >= $1 and created_at < $2 group by status order by status',
      [from, to],
    )
    const counts = panel(page, 'counts')
    await expect(counts.locator('[data-status-row]')).toHaveCount(statuses.length)
    for (const row of statuses) {
      await expect(
        counts.locator(`[data-status-row="${row.status}"] [data-count]`),
      ).toHaveAttribute('data-count', row.n)
      await expect(counts.locator(`[data-status-row="${row.status}"] [data-bar]`)).toHaveCount(1)
      await expect(counts.locator(`[data-status-row="${row.status}"] [data-status]`)).toContainText(
        row.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' ? 'MAX RETRIES' : row.status,
      )
    }
    const queues = await sql<{ queue_name: string; n: string }>(
      'select queue_name, count(*) n from dbos.workflow_status where created_at >= $1 and created_at < $2 and queue_name is not null group by 1 order by 2 desc, 1',
      [from, to],
    )
    await expect(counts.locator('[data-queue-row]')).toHaveCount(queues.length)
    for (const row of queues) {
      await expect(
        counts.locator(`[data-queue-row="${row.queue_name}"] [data-count]`),
      ).toHaveAttribute('data-count', row.n)
    }
  })

  test('at 390 px keeps the page from scrolling sideways and the chart labels at 13 px', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await signIn(page)
    await page.goto(custom())
    await expect(panel(page, 'rates').locator('[data-rate-chart]')).toBeVisible()
    await expect(panel(page, 'durations').locator('table')).toBeVisible()
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(overflow).toBeLessThanOrEqual(0)
    const size = await panel(page, 'rates')
      .locator('[data-series="started"] p')
      .evaluate((node) => getComputedStyle(node).fontSize)
    expect(size).toBe('13px')
  })

  test('at 1280 px keeps the chart labels at 13 px and every drawn chart row at one height', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await signIn(page)
    await page.goto(custom())
    const chart = panel(page, 'rates').locator('[data-rate-chart]')
    await expect(chart).toBeVisible()
    const rows = await chart.locator('[data-series]').evaluateAll((nodes) =>
      nodes.map((node) => ({
        size: getComputedStyle(node.querySelector('p') as Element).fontSize,
        drawn: node.querySelector('svg') !== null,
        height: Math.round(node.getBoundingClientRect().height),
      })),
    )
    expect(rows.length).toBe(3)
    for (const row of rows) expect(row.size).toBe('13px')
    expect(new Set(rows.filter((row) => row.drawn).map((row) => row.height)).size).toBe(1)
  })

  test('charts the rates with patterns and a table that holds the same numbers', async ({
    page,
  }) => {
    await signIn(page)
    await page.goto(custom())
    const rates = panel(page, 'rates')
    await expect(rates.locator('[data-rate-chart]')).toBeVisible()
    await expect(rates.locator('[data-series="started"]')).toContainText('vertical hatch')
    await expect(rates.locator('[data-series="succeeded"]')).toContainText('solid')
    await expect(rates.locator('[data-series="failed"]')).toContainText('diagonal hatch')
    await expect(rates.locator('pattern#rate-failed')).toHaveCount(1)
    await expect(rates.locator('pattern#rate-running')).toHaveCount(1)
    await rates.getByText('Show as table').click()
    const [totals] = await sql<{ s: string; ok: string; bad: string }>(
      `select count(*) filter (where coalesce(started_at_epoch_ms, case when queue_name is null then created_at end) >= $1
                                      and coalesce(started_at_epoch_ms, case when queue_name is null then created_at end) < $2) s,
              count(*) filter (where status = 'SUCCESS' and completed_at >= $1 and completed_at < $2) ok,
              count(*) filter (where status in ('ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED') and completed_at >= $1 and completed_at < $2) bad
         from dbos.workflow_status where created_at >= $1 and created_at < $2`,
      [from, to],
    )
    await expect(rates.locator('[data-total="started"]')).toHaveText(
      Number(totals?.s).toLocaleString('en-US'),
    )
    await expect(rates.locator('[data-total="succeeded"]')).toHaveText(
      Number(totals?.ok).toLocaleString('en-US'),
    )
    await expect(rates.locator('[data-total="failed"]')).toHaveText(
      Number(totals?.bad).toLocaleString('en-US'),
    )
    const chartTotal = await rates
      .locator('[data-series="started"] rect[data-value]')
      .evaluateAll((nodes) =>
        nodes.reduce((sum, n) => sum + Number(n.getAttribute('data-value')), 0),
      )
    expect(chartTotal).toBe(Number(totals?.s))
  })

  test('shows queue wait, the oldest enqueued workflow and duration percentiles equal to the database', async ({
    page,
  }) => {
    await signIn(page)
    await page.goto(custom())
    const queue = `ov-queue-${tag}`
    const [wait] = await sql<{ n: string; mx: string }>(
      `select count(*) n, max(started_at_epoch_ms - created_at) mx from dbos.workflow_status
        where created_at >= $1 and created_at < $2 and queue_name = $3
          and started_at_epoch_ms is not null and started_at_epoch_ms >= created_at`,
      [from, to, queue],
    )
    const waitRow = panel(page, 'queue-wait').locator(`[data-queue-wait-row="${queue}"]`)
    await expect(waitRow.locator('[data-samples]')).toHaveAttribute('data-samples', String(wait?.n))
    await expect(waitRow.locator('[data-cell="max"]')).toHaveAttribute('data-ms', String(wait?.mx))

    const [oldest] = await sql<{ workflow_uuid: string; created_at: string }>(
      `select workflow_uuid, created_at from dbos.workflow_status
        where status = 'ENQUEUED'
        order by created_at, workflow_uuid limit 1`,
    )
    await expect(panel(page, 'oldest-enqueued').locator('[data-oldest-id]')).toHaveAttribute(
      'data-oldest-id',
      String(oldest?.workflow_uuid),
    )
    await expect(panel(page, 'oldest-enqueued').locator('[data-oldest-created]')).toHaveAttribute(
      'data-oldest-created',
      String(oldest?.created_at),
    )

    const names = await sql<{
      name: string
      n: string
      p50: string
      p95: string
      p99: string
      mx: string
    }>(
      `select name, count(*) n,
              percentile_disc(0.5) within group (order by completed_at - coalesce(started_at_epoch_ms, created_at)) p50,
              percentile_disc(0.95) within group (order by completed_at - coalesce(started_at_epoch_ms, created_at)) p95,
              percentile_disc(0.99) within group (order by completed_at - coalesce(started_at_epoch_ms, created_at)) p99,
              max(completed_at - coalesce(started_at_epoch_ms, created_at)) mx
         from dbos.workflow_status
        where created_at >= $1 and created_at < $2 and completed_at is not null
          and status in ('SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED')
          and completed_at >= coalesce(started_at_epoch_ms, created_at)
        group by name`,
      [from, to],
    )
    const durations = panel(page, 'durations')
    await expect(durations.locator('[data-duration-row]')).toHaveCount(names.length)
    for (const row of names) {
      const own = durations.locator(`[data-duration-row="${row.name}"]`)
      await expect(own.locator('[data-samples]')).toHaveAttribute('data-samples', row.n)
      for (const [cell, value] of [
        ['p50', row.p50],
        ['p95', row.p95],
        ['p99', row.p99],
        ['max', row.mx],
      ] as const) {
        await expect(own.locator(`[data-cell="${cell}"]`)).toHaveAttribute('data-ms', value)
      }
    }
  })

  test('refreshes in the background on its own interval and pauses while the tab is hidden', {
    tag: pgIndependent,
  }, async ({ page }) => {
    await signIn(page)
    await page.waitForLoadState('networkidle')
    const seen = recordPanelRequests(page)
    await page.goto('/')
    await expect(panel(page, 'counts').locator('[data-status-row]').first()).toBeVisible()
    await expect.poll(() => new Set(seen.map((s) => s.panel)).size).toBe(5)
    expect(seen.every((s) => !s.background)).toBe(true)
    await expect
      .poll(() => seen.filter((s) => s.background).length, { timeout: 70_000 })
      .toBeGreaterThanOrEqual(5)
    const firsts = new Set<string>()
    for (const request of seen) {
      expect(request.background).toBe(firsts.has(request.panel))
      firsts.add(request.panel)
    }

    await setVisibility(page, 'hidden')
    await page.waitForTimeout(1_000)
    const paused = seen.length
    await page.waitForTimeout(35_000)
    expect(seen.length).toBe(paused)

    await setVisibility(page, 'visible')
    await expect.poll(() => seen.length, { timeout: 40_000 }).toBeGreaterThan(paused)
  })

  test('shows a timeout in its own panel only while the others keep showing', async ({
    page,
  }, testInfo) => {
    await page.route('**/api/overview/rates*', (route) =>
      route.fulfill({
        status: 504,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'query_timeout',
          message:
            'The query ran past the 10 second limit and was stopped. Choose a narrower time range and try again.',
        }),
      }),
    )
    await signIn(page)
    await page.goto(custom())
    const failure = panel(page, 'rates').locator('[data-error-kind="query_timeout"]')
    await expect(failure).toBeVisible()
    await expect(failure).toContainText('narrower time range')
    await expect(page.locator('[data-error-kind]')).toHaveCount(1)
    await expect(panel(page, 'counts').locator('[data-status-row]').first()).toBeVisible()
    await expect(panel(page, 'durations').locator('[data-duration-row]').first()).toBeVisible()
    await expect(panel(page, 'queue-wait').locator('[data-queue-wait-row]').first()).toBeVisible()
    await testInfo.attach('overview-one-panel-timeout', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    })
  })
})

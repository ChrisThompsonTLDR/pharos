import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import pg from 'pg'
import type { FixtureHandle } from '../harness/config.ts'
import { pgIndependent } from './spec-set.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wfl_${tag}`
const connectionName = `workflow-list-${tag}`
const cards = '[data-workflow-id]'

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
let startedAt = 0

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

function idOf(n: number): string {
  return `ui-${tag}-${String(n).padStart(3, '0')}`
}

function statusOf(n: number): string {
  if (n === 119) return 'SUCCESS'
  if (n === 118) return 'ENQUEUED'
  return ['SUCCESS', 'SUCCESS', 'ERROR', 'PENDING', 'ENQUEUED'][n % 5] as string
}

type Row = { id: string; createdAt: number; status?: string; name?: string }

async function insertRows(rows: Row[]) {
  await withClient(adminFor(clone), async (c) => {
    for (const row of rows) {
      const status = row.status ?? 'SUCCESS'
      const finished = status === 'SUCCESS' || status === 'ERROR'
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name,
            executor_id, created_at, updated_at, started_at_epoch_ms, completed_at)
         values ($1, $2, $3, $4, 'ui-list-v1', 'ui-list-app', 'exec-ui', $5, $5, $6, $7)`,
        [
          row.id,
          status,
          row.name ?? `uilist.${tag}`,
          status === 'ENQUEUED' ? 'ui-queue' : null,
          row.createdAt,
          status === 'ENQUEUED' ? null : row.createdAt + 5,
          finished ? row.createdAt + 900 : null,
        ],
      )
    }
  })
}

async function dbTop(limit: number, sinceMs: number, untilMs = Date.now() + 60_000) {
  return withClient(adminFor(clone), async (c) => {
    const result = await c.query<{ id: string }>(
      `select workflow_uuid as id from dbos.workflow_status
        where created_at >= $1 and created_at < $2
        order by created_at desc, workflow_uuid desc limit $3`,
      [sinceMs, untilMs, limit],
    )
    return result.rows.map((r) => r.id)
  })
}

async function dbCount(sinceMs: number) {
  return withClient(adminFor(clone), async (c) => {
    const result = await c.query<{ n: string }>(
      'select count(*) as n from dbos.workflow_status where created_at >= $1',
      [sinceMs],
    )
    return Number(result.rows[0]?.n)
  })
}

const shownIds = (page: Page) =>
  page.locator(cards).evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-workflow-id')))

async function signIn(page: Page) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

type Seen = { at: number; background: boolean; url: string }

function recordListRequests(page: Page): Seen[] {
  const seen: Seen[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/workflows') {
      seen.push({
        at: Date.now(),
        background: request.headers()['x-background-poll'] === '1',
        url: request.url(),
      })
    }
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
  startedAt = Date.now()
  await withClient(stack.adminUrl, (c) =>
    c.query(`create database "${clone}" template "${fixture.frozenDatabase}"`),
  )
  const newest = await withClient(adminFor(clone), async (c) => {
    const result = await c.query<{ newest: string | null }>(
      'select max(created_at) as newest from dbos.workflow_status',
    )
    return Number(result.rows[0]?.newest ?? 0)
  })
  const firstCreatedAt = Math.max(newest + 1, startedAt - 120_000)
  const recent: Row[] = Array.from({ length: 120 }, (_, i) => ({
    id: idOf(i),
    createdAt: firstCreatedAt + i,
    status: statusOf(i),
  }))
  const old: Row[] = Array.from({ length: 5 }, (_, i) => ({
    id: `ui-${tag}-old-${i}`,
    createdAt: startedAt - 3 * 3_600_000 + i * 1_000,
  }))
  await insertRows([...recent, ...old])
  await withClient(adminFor(clone), async (c) => {
    for (let step = 1; step <= 30; step++) {
      await c.query(
        `insert into dbos.operation_outputs
           (workflow_uuid, function_id, function_name, started_at_epoch_ms, completed_at_epoch_ms, error)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          idOf(119),
          step,
          `step_${step}`,
          startedAt + step * 100,
          step === 12 ? null : startedAt + step * 100 + 40,
          step === 20 ? 'boom' : null,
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

test.describe('the workflow list', () => {
  test.describe.configure({ mode: 'serial' })

  test('shows the newest workflows as two-line cards, the exact total, and loads more by keyset', async ({
    page,
  }) => {
    await signIn(page)
    await page.goto('/workflows')
    await expect(page.locator(cards)).toHaveCount(50)
    const since = Date.now() - 24 * 3_600_000 - 60_000
    expect(await shownIds(page)).toEqual(await dbTop(50, since))

    const expectedTotal = await dbCount(Date.now() - 24 * 3_600_000)
    await expect(page.locator('[data-total]')).toHaveAttribute(
      'data-total',
      expectedTotal.toLocaleString('en-US'),
    )
    await expect(page.locator('[data-total]')).toContainText('in the last 24 hours')

    const card = page.locator(`[data-workflow-id="${idOf(119)}"]`)
    await expect(card).toContainText(idOf(119))
    await expect(card).toContainText(`uilist.${tag}`)
    await expect(card).toContainText('ui-list-v1')
    await expect(card).toContainText('ago')
    await expect(card).toContainText('895 ms')
    const bars = card.locator('[data-step-bars="24"]')
    await expect(bars).toHaveAttribute('aria-label', /30 steps: 27 completed, 1 failed, 2 running/)
    await expect(bars.locator('[data-bar="failed"]')).toHaveCount(1)
    await expect(bars.locator('[data-bar="running"]')).toHaveCount(1)
    const waiting = page.locator(`[data-workflow-id="${idOf(118)}"]`)
    await expect(waiting.locator('[data-status]')).toHaveText(/ENQUEUED/)
    await expect(waiting.locator('[data-bar="waiting"]')).toHaveCount(1)
    await expect(waiting).toContainText('queue ui-queue')

    await page.getByRole('button', { name: 'Load more' }).click()
    await expect(page.locator(cards)).toHaveCount(100)
    const ids = await shownIds(page)
    expect(new Set(ids).size).toBe(100)
    expect(ids).toEqual(await dbTop(100, since))
  })

  test('never repeats or skips a row when workflows arrive between pages', async ({ page }) => {
    let held: (() => void) | null = null
    const polls = new Promise<void>((resolve) => {
      held = resolve
    })
    await page.route('**/api/workflows?*', async (route) => {
      if (route.request().headers()['x-background-poll'] === '1') await polls
      await route.continue()
    })
    await signIn(page)
    await page.goto('/workflows')
    await expect(page.locator(cards)).toHaveCount(50)
    const before = await shownIds(page)

    const arrivals: Row[] = Array.from({ length: 5 }, (_, i) => ({
      id: `ui-${tag}-arrived-${i}`,
      createdAt: Date.now() + i,
    }))
    await insertRows(arrivals)

    await page.getByRole('button', { name: 'Load more' }).click()
    await expect(page.locator(cards)).toHaveCount(100)
    const second = await shownIds(page)
    expect(new Set(second).size).toBe(100)
    expect(second.slice(0, 50)).toEqual(before)
    expect(second.some((id) => id?.includes('arrived'))).toBe(false)

    ;(held as unknown as () => void)()
    const since = Date.now() - 24 * 3_600_000 - 60_000
    await expect(async () => {
      const ids = await shownIds(page)
      expect(new Set(ids).size).toBe(ids.length)
      expect(ids).toEqual(await dbTop(ids.length, since))
      expect(ids.slice(0, 5)).toEqual(arrivals.map((a) => a.id).reverse())
    }).toPass({ timeout: 30_000 })
  })

  test('keeps the time range, the selected workflow and the page position in the address', async ({
    page,
    context,
  }) => {
    await signIn(page)
    await page.goto('/workflows')
    await expect(page.locator(cards)).toHaveCount(50)
    await expect(page.locator(`[data-workflow-id^="ui-${tag}-old"]`)).toHaveCount(0)

    await page.getByLabel('Time range').selectOption({ label: 'last 1h' })
    await expect(page).toHaveURL(/range=1h/)
    await expect(page.locator('[data-total]')).toContainText('in the last hour')
    await page.reload()
    await expect(page.getByLabel('Time range')).toHaveValue('1h')
    await expect(page.locator(cards)).toHaveCount(50)

    await page.getByLabel('Time range').selectOption({ label: 'last 7d' })
    await expect(page).toHaveURL(/range=7d/)
    await expect(page.locator(`[data-workflow-id^="ui-${tag}-old"]`)).toHaveCount(0)

    await page.getByLabel('Time range').selectOption({ label: 'custom range' })
    await expect(page).toHaveURL(/range=custom&|range=custom$/)
    const local = (ms: number) =>
      page.evaluate((value) => {
        const d = new Date(value - new Date(value).getTimezoneOffset() * 60_000)
        return d.toISOString().slice(0, 16)
      }, ms)
    await page.getByLabel('Range start').fill(await local(startedAt - 3 * 3_600_000 - 600_000))
    await page.getByLabel('Range end').fill(await local(startedAt - 3 * 3_600_000 + 600_000))
    await expect(page.locator(cards)).toHaveCount(5)
    await expect(page.locator('[data-total]')).toHaveAttribute('data-total', '5')
    expect(page.url()).toMatch(/range=custom/)
    expect(page.url()).toMatch(/from=\d+/)
    expect(page.url()).toMatch(/to=\d+/)

    const shared = await context.newPage()
    await shared.goto(page.url())
    await expect(shared.locator(cards)).toHaveCount(5)
    await expect(shared.getByLabel('Time range')).toHaveValue('custom')
    await shared.close()

    await page.locator(`[data-workflow-id="ui-${tag}-old-2"]`).click()
    await expect(page).toHaveURL(/workflow=ui-.*-old-2/)
    await expect(page.locator('[data-selected-id]')).toHaveText(`ui-${tag}-old-2`)
    await page.reload()
    await expect(page.locator('[data-selected-id]')).toHaveText(`ui-${tag}-old-2`)
    await expect(page.locator('[data-selected="true"]')).toHaveCount(1)
    await expect(page.locator(`[data-workflow-id="ui-${tag}-old-2"]`)).toHaveAttribute(
      'data-selected',
      'true',
    )

    const since = Date.now() - 24 * 3_600_000 - 60_000
    const top = await dbTop(12, since)
    const row = await withClient(adminFor(clone), async (c) => {
      const result = await c.query<{ created_at: string }>(
        'select created_at from dbos.workflow_status where workflow_uuid = $1',
        [top[9]],
      )
      return result.rows[0]?.created_at
    })
    await page.goto(`/workflows?after=${row}:${top[9]}`)
    await expect(page.locator(cards).first()).toHaveAttribute('data-workflow-id', top[10] ?? '')
    await expect(page.getByRole('link', { name: 'Back to the newest' })).toBeVisible()
  })

  test('keeps how far the list was loaded in the address, so a shared view shows the same rows', async ({
    page,
    context,
  }) => {
    await signIn(page)
    await page.goto('/workflows')
    await expect(page.locator(cards)).toHaveCount(50)
    await page.getByRole('button', { name: 'Load more' }).click()
    await expect(page.locator(cards)).toHaveCount(100)
    await expect(page).toHaveURL(/through=/)
    await page.locator(`[data-workflow-id="${idOf(30)}"]`).click()
    await expect(page).toHaveURL(/workflow=/)
    await expect(page).toHaveURL(/through=/)
    const mine = await shownIds(page)

    const shared = await context.newPage()
    await shared.goto(page.url())
    await expect(shared.locator(cards)).toHaveCount(100)
    expect(await shownIds(shared)).toEqual(mine)
    await expect(shared.locator('[data-selected-id]')).toHaveText(idOf(30))
    await shared.close()
  })

  test('has a designed empty view', async ({ page }) => {
    await signIn(page)
    await page.goto('/workflows?range=custom&from=1000&to=2000')
    await expect(page.locator('[data-state="empty"]')).toContainText('No workflows')
    await expect(page.locator(cards)).toHaveCount(0)
  })

  test('has a designed loading view while the first page is on its way', async ({
    page,
  }, testInfo) => {
    await page.route('**/api/workflows?*', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2_500))
      await route.continue()
    })
    await signIn(page)
    await page.goto('/workflows')
    const loading = page.locator('[data-state="loading"]')
    await expect(loading).toContainText('Loading workflows')
    await testInfo.attach('workflow-list-loading', {
      body: await page.screenshot(),
      contentType: 'image/png',
    })
    await expect(page.locator(cards)).toHaveCount(50)
    await expect(loading).toHaveCount(0)
  })

  test('polls in the background without renewing the session, and pauses while the tab is hidden', {
    tag: pgIndependent,
  }, async ({ page }) => {
    const seen = recordListRequests(page)
    await signIn(page)
    await page.goto('/workflows')
    await expect(page.locator(cards)).toHaveCount(50)
    expect(seen[0]?.background).toBe(false)
    await expect
      .poll(() => seen.filter((s) => s.background).length, { timeout: 30_000 })
      .toBeGreaterThanOrEqual(2)
    expect(seen.slice(1).every((s) => s.background)).toBe(true)

    await setVisibility(page, 'hidden')
    await page.waitForTimeout(1_000)
    const paused = seen.length
    await page.waitForTimeout(13_000)
    expect(seen.length).toBe(paused)

    await setVisibility(page, 'visible')
    await expect.poll(() => seen.length, { timeout: 15_000 }).toBeGreaterThan(paused)
  })

  test(
    'marks the list stale with a banner when a refresh fails, and never retries on its own',
    { tag: pgIndependent },
    async ({ page }, testInfo) => {
      const seen = recordListRequests(page)
      await signIn(page)
      await page.goto('/workflows')
      await expect(page.locator(cards)).toHaveCount(50)
      const before = await shownIds(page)

      let failing = true
      await page.route('**/api/workflows?*', async (route) => {
        if (!failing) return route.continue()
        return route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'database_unreachable',
            message:
              'the server refused the connection: nothing is listening at that host and port',
          }),
        })
      })
      const banner = page.locator('[data-state="stale"]')
      await expect(banner).toBeVisible({ timeout: 20_000 })
      await expect(banner).toContainText('Stale')
      await expect(banner).toContainText('nothing is listening')
      await expect(page.locator('[data-stale="true"]')).toBeVisible()
      expect(await shownIds(page)).toEqual(before)
      await testInfo.attach('workflow-list-stale', {
        body: await page.screenshot(),
        contentType: 'image/png',
      })

      const afterFailure = seen.length
      await page.waitForTimeout(8_000)
      expect(seen.length).toBe(afterFailure)
      await setVisibility(page, 'hidden')
      await setVisibility(page, 'visible')
      await page.waitForTimeout(3_000)
      expect(seen.length).toBe(afterFailure)

      failing = false
      await banner.getByRole('button', { name: 'Try again' }).click()
      await expect(banner).toHaveCount(0)
      await expect(page.locator('[data-stale="false"]')).toBeVisible()
    },
  )

  test('says a query ran too long, suggests a narrower range, retries nothing, shows no partial list', async ({
    page,
  }, testInfo) => {
    const seen = recordListRequests(page)
    const holder = new pg.Client({ connectionString: adminFor(clone) })
    await holder.connect()
    await holder.query('begin')
    await holder.query('lock table dbos.workflow_status in access exclusive mode')
    try {
      await signIn(page)
      await page.goto('/workflows')
      const failure = page.locator('[data-error-kind="query_timeout"]')
      await expect(failure).toBeVisible({ timeout: 40_000 })
      await expect(failure).toContainText('narrower time range')
      await expect(page.locator(cards)).toHaveCount(0)
      await expect(page.locator('[data-total]')).toHaveCount(0)
      await testInfo.attach('workflow-list-timeout', {
        body: await page.screenshot(),
        contentType: 'image/png',
      })
      const attempts = seen.length
      await page.waitForTimeout(8_000)
      expect(seen.length).toBe(attempts)
      expect(attempts).toBe(1)
      await setVisibility(page, 'hidden')
      await setVisibility(page, 'visible')
      await page.waitForTimeout(3_000)
      expect(seen.length).toBe(attempts)
    } finally {
      await holder.query('rollback')
      await holder.end()
    }
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(page.locator(cards)).toHaveCount(50, { timeout: 20_000 })
    await testInfo.attach('workflow-list', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    })
  })
})

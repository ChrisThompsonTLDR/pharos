import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wff_${tag}`
const connectionName = `workflow-filters-${tag}`
const cards = '[data-workflow-id]'
const hour = 3_600_000

const appA = `app-${tag}-a`
const appB = `app-${tag}-b`
const oldUser = `user-${tag}-old`
const nameA = `flt.${tag}.a`
const nameB = `flt.${tag}.b`
const bigName = `big.${tag}`
const manyName = (k: number) => `many.${tag}.${String(k).padStart(2, '0')}`

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
let startedAt = 0
let sdkRows = 0

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

type Chosen = (string | null)[]

type Filters = {
  status?: Chosen
  queue?: Chosen
  name?: Chosen
  version?: Chosen
  executor?: Chosen
  user?: Chosen
  application?: Chosen
}

const columns = {
  status: 'status',
  queue: 'queue_name',
  name: 'name',
  version: 'application_version',
  executor: 'executor_id',
  user: 'authenticated_user',
  application: 'application_name',
} as const

type Field = keyof typeof columns

const shown = (n: number) => (n > 10_000 ? '10,000+' : n.toLocaleString('en-US'))

function where(filters: Filters, skip: Field | null, first: number) {
  const conditions: string[] = []
  const values: unknown[] = []
  for (const field of Object.keys(columns) as Field[]) {
    const chosen = filters[field]
    if (field === skip || chosen === undefined || chosen.length === 0) continue
    const texts = chosen.filter((v): v is string => v !== null)
    const withNull = texts.length < chosen.length
    if (texts.length === 0) {
      conditions.push(`${columns[field]} is null`)
      continue
    }
    values.push(texts)
    const test = `${columns[field]} = any($${first + values.length - 1}::text[])`
    conditions.push(withNull ? `(${test} or ${columns[field]} is null)` : test)
  }
  return { sql: conditions.map((c) => ` and ${c}`).join(''), values }
}

type DbRow = { value: string | null; count: number }

async function dbFacet(field: Field, sinceMs: number, filters: Filters = {}): Promise<DbRow[]> {
  const extra = where(filters, field, 2)
  return withClient(adminFor(clone), async (c) => {
    const result = await c.query<{ value: string | null; n: string }>(
      `select ${columns[field]} as value, count(*) as n
         from dbos.workflow_status
        where created_at >= $1${extra.sql}
        group by ${columns[field]}`,
      [sinceMs, ...extra.values],
    )
    return result.rows
      .map((r) => ({ value: r.value, count: Number(r.n) }))
      .sort((a, b) => b.count - a.count || (a.value ?? '￿').localeCompare(b.value ?? '￿', 'en'))
  })
}

async function dbCount(sinceMs: number, filters: Filters = {}) {
  const extra = where(filters, null, 2)
  return withClient(adminFor(clone), async (c) => {
    const result = await c.query<{ n: string }>(
      `select count(*) as n from dbos.workflow_status where created_at >= $1${extra.sql}`,
      [sinceMs, ...extra.values],
    )
    return Number(result.rows[0]?.n)
  })
}

async function dbTop(limit: number, sinceMs: number, filters: Filters = {}) {
  const extra = where(filters, null, 3)
  return withClient(adminFor(clone), async (c) => {
    const result = await c.query<{ id: string }>(
      `select workflow_uuid as id from dbos.workflow_status
        where created_at >= $1${extra.sql}
        order by created_at desc, workflow_uuid desc limit $2`,
      [sinceMs, limit, ...extra.values],
    )
    return result.rows.map((r) => r.id)
  })
}

const shownIds = (page: Page) =>
  page.locator(cards).evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-workflow-id')))

const keyOf = (value: string | null) => (value === null ? '<null>' : `text:${value}`)

async function railValues(page: Page, field: string) {
  return page.locator(`[data-facet="${field}"] li > label`).evaluateAll((nodes) =>
    nodes.map((n) => ({
      value: n.hasAttribute('data-facet-null') ? null : (n.getAttribute('data-facet-value') ?? ''),
      count: n.getAttribute('data-count') ?? '',
    })),
  )
}

async function expectRail(page: Page, field: Field, expected: DbRow[]) {
  if (field === 'application') return
  const key = field === 'version' ? 'applicationVersion' : field
  const top = expected.slice(0, 20)
  await expect
    .poll(async () => (await railValues(page, key)).map((r) => keyOf(r.value)).sort(), {
      timeout: 20_000,
    })
    .toEqual(top.map((r) => keyOf(r.value)).sort())
  const rail = new Map((await railValues(page, key)).map((r) => [keyOf(r.value), r.count]))
  for (const row of top) {
    expect(rail.get(keyOf(row.value)), `${field} ${row.value}`).toBe(shown(row.count))
  }
}

async function expectTotal(page: Page, n: number) {
  await expect(page.locator('[data-total]')).toHaveAttribute('data-total', shown(n))
}

async function signIn(page: Page) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

async function openList(page: Page, query = '') {
  await page.goto(`/workflows${query}`)
  await expect(page.locator('[data-facet="status"]')).toBeVisible()
  await expect(page.locator('[data-facet="status"] li').first()).toBeVisible()
}

async function choose(page: Page, field: string, value: string | null) {
  const label =
    value === null
      ? `[data-facet="${field}"] [data-facet-null]`
      : `[data-facet="${field}"] [data-facet-value="${value}"]`
  const box = page.locator(`${label} input`)
  await box.click()
  await expect(box).toBeChecked()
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
  await withClient(adminFor(clone), async (c) => {
    const real = await c.query<{ n: string; newest: string | null }>(
      'select count(*) as n, max(created_at) as newest from dbos.workflow_status',
    )
    sdkRows = Number(real.rows[0]?.n)
    const newest = real.rows[0]?.newest
    if (sdkRows > 0 && newest !== null && newest !== undefined) {
      await c.query('update dbos.workflow_status set created_at = created_at + $1::bigint', [
        startedAt - 5 * 60_000 - Number(newest),
      ])
    }
    const statuses = ['SUCCESS', 'ERROR', 'PENDING']
    for (let i = 0; i < 12; i++) {
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name,
            executor_id, authenticated_user, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
        [
          `flt-${tag}-${i}`,
          statuses[i % 3],
          i % 2 === 0 ? nameA : nameB,
          i % 4 === 0 ? `queue-${tag}-fast` : i % 4 === 1 ? `queue-${tag}-slow` : null,
          i < 6 ? `ver-${tag}-1` : `ver-${tag}-2`,
          i < 8 ? appA : appB,
          `exec-${tag}-${i % 3}`,
          i % 5 === 0 ? null : i % 2 === 0 ? `user-${tag}-ann` : `user-${tag}-bob`,
          startedAt - (i + 1) * 60_000,
        ],
      )
    }
    await c.query(
      `insert into dbos.workflow_status
         (workflow_uuid, status, name, application_version, application_name, executor_id,
          authenticated_user, created_at, updated_at)
       select $1 || '-' || g, 'SUCCESS', $2, $3, $4, $5, '', $6::bigint - g * 1000, $6::bigint - g * 1000
         from generate_series(1, 3) as g`,
      [`sdk-${tag}`, `sdk.${tag}`, `ver-${tag}-1`, appA, `exec-${tag}-0`, startedAt - 90_000],
    )
    for (let k = 1; k <= 25; k++) {
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, application_version, application_name, executor_id,
            created_at, updated_at)
         select $1 || '-' || g, 'SUCCESS', $2, $3, $4, $5, $6::bigint - g * 1000, $6::bigint - g * 1000
           from generate_series(1, $7::int) as g`,
        [
          `many-${tag}-${k}`,
          manyName(k),
          `ver-${tag}-1`,
          appA,
          `exec-${tag}-0`,
          startedAt,
          100 + k,
        ],
      )
    }
    await c.query(
      `insert into dbos.workflow_status
         (workflow_uuid, status, name, application_version, application_name, executor_id,
          authenticated_user, created_at, updated_at)
       select $1 || '-' || g, 'SUCCESS', $2, $3, $4, $5, $6, $7::bigint - g * 1000, $7::bigint - g * 1000
         from generate_series(1, 4) as g`,
      [
        `old-${tag}`,
        `old.${tag}`,
        `ver-${tag}-1`,
        appA,
        `exec-${tag}-0`,
        oldUser,
        startedAt - 72 * hour,
      ],
    )
    await c.query(
      `insert into dbos.workflow_status
         (workflow_uuid, status, name, application_version, application_name, executor_id,
          created_at, updated_at)
       select $1 || '-' || g, 'SUCCESS', $2, $3, $4, $5, $6::bigint - g * 10, $6::bigint - g * 10
         from generate_series(1, 10001) as g`,
      [`big-${tag}`, bigName, `ver-${tag}-1`, appA, `exec-${tag}-0`, startedAt - 100 * hour],
    )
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

const since24 = () => Date.now() - 24 * hour - 60_000

test.describe('filters and facets', () => {
  test.describe.configure({ mode: 'serial' })

  test('each facet shows the counts the database has inside the time range, rows a real SDK wrote included', async ({
    page,
  }) => {
    expect(
      sdkRows,
      'the fixture holds workflows written by a real DBOS application',
    ).toBeGreaterThan(0)
    await signIn(page)
    await openList(page)
    const since = since24()
    for (const field of ['status', 'queue', 'name', 'version', 'executor', 'user'] as const) {
      await expectRail(page, field, await dbFacet(field, since))
    }
    expect(await railValues(page, 'name')).toHaveLength(20)
    await expectTotal(page, await dbCount(since))
    const realOnly = await withClient(adminFor(clone), async (c) => {
      const result = await c.query<{ n: string }>(
        `select count(*) as n from dbos.workflow_status
          where created_at >= $1 and workflow_uuid not like $2 and workflow_uuid not like $3
            and workflow_uuid not like $4 and workflow_uuid not like $5 and workflow_uuid not like $6`,
        [since, `flt-${tag}%`, `sdk-${tag}%`, `many-${tag}%`, `old-${tag}%`, `big-${tag}%`],
      )
      return Number(result.rows[0]?.n)
    })
    expect(realOnly, 'the real SDK rows are inside the range the page counts').toBe(sdkRows)
  })

  test('at 1280 px keeps every facet count inside the rail, and names each facet with the label and a singular or plural count', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await signIn(page)
    await openList(page)
    const rail = page.locator('[data-pane="facets"]')
    const box = await rail.boundingBox()
    if (box === null) throw new Error('the filter rail has no box on the page')
    const rows = rail.locator('[data-count]')
    expect(await rows.count()).toBeGreaterThan(0)
    for (const row of await rows.all()) {
      const count = await row.locator('span.font-mono').boundingBox()
      if (count === null) throw new Error('a facet count has no box on the page')
      expect(count.x + count.width).toBeLessThanOrEqual(box.x + box.width)
    }
    expect(await rail.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(
      0,
    )
    const names = await rail
      .locator('input[type="checkbox"]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label') ?? ''))
    for (const name of names) {
      expect(name).not.toMatch(/\b1 workflows$/)
      expect(name).not.toMatch(/^[A-Z]+(_[A-Z]+)+,/)
    }
  })

  test('shows the top 20 values with "show more" for the rest, and "show fewer" to go back', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page)
    const since = since24()
    const all = await dbFacet('name', since)
    expect(all.length).toBeGreaterThan(20)
    await expect(page.locator('[data-facet="name"] li')).toHaveCount(20)
    expect((await railValues(page, 'name')).map((r) => r.value)).toEqual(
      all.slice(0, 20).map((r) => r.value),
    )
    await expect(page.locator('[data-facet-more="status"]')).toHaveCount(0)

    await page.locator('[data-facet-more="name"]').click()
    await expect(page.locator('[data-facet="name"] li')).toHaveCount(all.length)
    const rail = new Map((await railValues(page, 'name')).map((r) => [r.value, r.count]))
    for (const row of all) expect(rail.get(row.value)).toBe(shown(row.count))
    await expect(page.locator('[data-facet-more="name"]')).toHaveCount(0)
    await expect(page.locator('[data-state="empty"], [data-state="loading"]')).toHaveCount(0)
    expect((await shownIds(page)).length).toBeGreaterThan(0)

    await page.locator('[data-facet-fewer="name"]').click()
    await expect(page.locator('[data-facet="name"] li')).toHaveCount(20)
  })

  test('shows a value with more than 10,000 workflows as "10,000+"', async ({ page }) => {
    await signIn(page)
    await openList(page, '?range=7d')
    const big = page.locator(`[data-facet="name"] [data-facet-value="${bigName}"]`)
    await expect(big).toHaveAttribute('data-count', '10,000+')
    await expect(big).toContainText('10,000+')
    const week = Date.now() - 7 * 24 * hour - 60_000
    expect((await dbFacet('name', week)).find((r) => r.value === bigName)?.count).toBe(10_001)
    await expect(page.locator('[data-total]')).toHaveAttribute('data-total', '10,000+')
  })

  test('keeps the list and the rail on screen while a filter or "show more" loads', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page)
    const before = await shownIds(page)
    expect(before.length).toBeGreaterThan(0)
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route('**/api/workflow-facets?*', async (route) => {
      await held
      await route.continue()
    })
    await page.route('**/api/workflows?*', async (route) => {
      if (route.request().url().includes('executor=')) await held
      await route.continue()
    })
    await page.locator('[data-facet-more="name"]').click()
    await choose(page, 'executor', `exec-${tag}-0`)
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0)
    await expect(page.locator('[data-state="facets-loading"]')).toHaveCount(0)
    await expect(page.locator(cards).first()).toBeVisible()
    await expect(page.locator('[data-facet="status"] li').first()).toBeVisible()
    release()
    await expect
      .poll(() => shownIds(page))
      .toEqual(await dbTop(50, since24(), { executor: [`exec-${tag}-0`] }))
  })

  test('matches any value inside one facet and all facets together, and updates the list, the total and the other facets at once', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page)
    const since = since24()
    const ann = `user-${tag}-ann`
    const bob = `user-${tag}-bob`
    await choose(page, 'user', ann)
    const annOnly: Filters = { user: [ann] }
    await expectTotal(page, await dbCount(since, annOnly))
    await choose(page, 'user', bob)
    const either: Filters = { user: [ann, bob] }
    await expectTotal(page, await dbCount(since, either))
    expect((await dbCount(since, either)) > (await dbCount(since, annOnly))).toBe(true)
    await expect.poll(() => shownIds(page)).toEqual(await dbTop(50, since, either))

    await choose(page, 'status', 'ERROR')
    const combined: Filters = { user: [ann, bob], status: ['ERROR'] }
    await expectTotal(page, await dbCount(since, combined))
    expect((await dbCount(since, combined)) < (await dbCount(since, either))).toBe(true)
    await expect.poll(() => shownIds(page)).toEqual(await dbTop(50, since, combined))
    for (const field of ['queue', 'name', 'version', 'executor', 'status', 'user'] as const) {
      await expectRail(page, field, await dbFacet(field, since, combined))
    }

    await expect(page).toHaveURL(/status=/)
    await expect(page).toHaveURL(/user=/)
    await page.locator('[data-filter-chip="status:ERROR"]').click()
    await expectTotal(page, await dbCount(since, either))
  })

  test('filters on the empty string a TypeScript application writes and on unset values, both as clickable values', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page)
    const since = since24()
    const emptyRows = (await dbFacet('user', since)).find((r) => r.value === '')
    expect(
      emptyRows?.count,
      'rows written the way the TypeScript SDK writes them',
    ).toBeGreaterThanOrEqual(3)
    const none = page.locator('[data-facet="user"] [data-facet-value=""]')
    await expect(none).toContainText('(none)')
    await expect(none).toHaveAttribute('data-count', shown(emptyRows?.count ?? 0))
    const unset = page.locator('[data-facet="user"] [data-facet-null]')
    await expect(unset).toContainText('(not set)')

    await choose(page, 'user', '')
    await expect(page).toHaveURL(/user=%5B%22%22%5D|user=\[""\]/)
    await expectTotal(page, await dbCount(since, { user: [''] }))
    await expect.poll(() => shownIds(page)).toEqual(await dbTop(50, since, { user: [''] }))
    await expect(page.locator('[data-state="error"]')).toHaveCount(0)
    await expect(page.locator('[data-filter-chip="user:"]')).toContainText('user: (none)')

    await choose(page, 'user', null)
    const both: Filters = { user: ['', null] }
    await expectTotal(page, await dbCount(since, both))
    await expect.poll(() => shownIds(page)).toEqual(await dbTop(50, since, both))
    await expect(page).toHaveURL(/null/)

    await page.reload()
    await expect(page.locator('[data-facet="user"] [data-facet-value=""] input')).toBeChecked()
    await expect(page.locator('[data-facet="user"] [data-facet-null] input')).toBeChecked()
    await expectTotal(page, await dbCount(since, both))

    await page.locator('[data-facet="user"] [data-facet-value=""] input').click()
    await expectTotal(page, await dbCount(since, { user: [null] }))
  })

  test('keeps the filters in the address, so a shared view shows the same selection and counts', async ({
    page,
    context,
  }) => {
    await signIn(page)
    await openList(page)
    const since = since24()
    await choose(page, 'user', `user-${tag}-ann`)
    await choose(page, 'executor', `exec-${tag}-0`)
    await expect(page).toHaveURL(/user=/)
    await expect(page).toHaveURL(/executor=/)
    const chosen: Filters = { user: [`user-${tag}-ann`], executor: [`exec-${tag}-0`] }
    await expectTotal(page, await dbCount(since, chosen))

    await page.reload()
    await expect(
      page.locator(`[data-facet="user"] [data-facet-value="user-${tag}-ann"] input`),
    ).toBeChecked()
    await expectTotal(page, await dbCount(since, chosen))

    const shared = await context.newPage()
    await shared.goto(page.url())
    await expect(shared.locator('[data-facet="status"]')).toBeVisible()
    await expect(
      shared.locator(`[data-facet="executor"] [data-facet-value="exec-${tag}-0"] input`),
    ).toBeChecked()
    await expect.poll(() => shownIds(shared)).toEqual(await dbTop(50, since, chosen))
    await shared.close()
  })

  test('a bad filter in the address of another screen does not break it', async ({ page }) => {
    await signIn(page)
    await page.goto('/?status=null&user=true&version=1.10')
    await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible()
    await page.goto('/workflows?version=1.10')
    await expect(page.locator('[data-state="error"]')).toContainText('version must be text')
  })

  test('the application filter in the header scopes the whole screen, and with none chosen every application shows', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page)
    const since = since24()
    const everything = await dbCount(since)
    await expect(page.locator('[data-scope="all"]')).toHaveText('All applications')
    await expectTotal(page, everything)
    const dbApps = (await dbFacet('application', since))
      .map((r) => r.value)
      .filter((v): v is string => v !== null && v !== '')
      .sort()
    expect(dbApps).toContain(appA)
    expect(dbApps).toContain(appB)
    const options = await page
      .getByLabel('Application', { exact: true })
      .locator('option')
      .evaluateAll((nodes) => nodes.map((n) => (n as HTMLOptionElement).value))
    expect(options[0]).toBe('')
    expect(options.slice(1).sort()).toEqual(dbApps)

    await page.getByLabel('Application', { exact: true }).selectOption(appB)
    await expect(page).toHaveURL(/application=/)
    const scoped: Filters = { application: [appB] }
    await expect(page.locator('[data-scope]')).toHaveText(`Application ${appB}`)
    await expectTotal(page, await dbCount(since, scoped))
    await expect.poll(() => shownIds(page)).toEqual(await dbTop(50, since, scoped))
    for (const field of ['status', 'queue', 'name', 'version', 'executor', 'user'] as const) {
      await expectRail(page, field, await dbFacet(field, since, scoped))
    }
    const stillAll = await page
      .getByLabel('Application', { exact: true })
      .locator('option')
      .evaluateAll((nodes) => nodes.map((n) => (n as HTMLOptionElement).value))
    expect(stillAll.slice(1).sort()).toEqual(dbApps)

    await page.reload()
    await expect(page.getByLabel('Application', { exact: true })).toHaveValue(appB)
    await page.getByLabel('Application', { exact: true }).selectOption('')
    await expect(page.locator('[data-scope="all"]')).toBeVisible()
    await expectTotal(page, everything)
  })

  test('a filter on a column without an index bounds the scan to the newest 50,000 workflows, keeps the range and says why, and a result can be cleared in one click', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page, '?range=7d')
    const week = Date.now() - 7 * 24 * hour - 60_000
    await expectTotal(page, await dbCount(week))
    await expect(page.locator('[data-state="index-limit"]')).toHaveCount(0)
    await expect(page.getByLabel('Time range').locator('option[value="7d"]')).toBeEnabled()

    const bounded = page.waitForResponse(
      (response) => response.url().includes('/api/workflows?') && response.url().includes('user='),
    )
    await choose(page, 'user', oldUser)
    const body = (await (await bounded).json()) as {
      applied: { fromMs: number; toMs: number; limitedBy: string[]; bounded: boolean }
    }
    expect(body.applied.bounded).toBe(true)
    expect(body.applied.limitedBy).toEqual(['user'])
    expect(body.applied.toMs - body.applied.fromMs).toBe(7 * 24 * hour)

    const notice = page.locator('[data-state="index-limit"]')
    await expect(notice).toBeVisible()
    await expect(notice).toContainText('user')
    await expect(notice).toContainText('no database index')
    await expect(notice).toContainText('index')
    await expect(notice).toContainText('lifts the bound')
    await expect(notice).toHaveAttribute('data-bounded', 'true')
    await expect(page.getByLabel('Time range').locator('option[value="7d"]')).toBeEnabled()
    await expect(page).toHaveURL(/range=7d/)
    await expect(page.getByLabel('Time range')).toHaveValue('7d')
    await expectTotal(page, await dbCount(week, { user: [oldUser] }))
    await expect(page.locator(cards).first()).toBeVisible()

    await page.locator('[data-action="clear-filters"]').click()
    await expect(page.locator(cards).first()).toBeVisible()
    await expect(page).not.toHaveURL(/user=/)
    await expect(page.locator('[data-state="index-limit"]')).toHaveCount(0)
    await expect(page.getByLabel('Time range')).toHaveValue('7d')
  })

  test('a filter on an indexed column keeps the longer presets', async ({ page }) => {
    await signIn(page)
    await openList(page, '?range=7d')
    await choose(page, 'status', 'SUCCESS')
    const week = Date.now() - 7 * 24 * hour - 60_000
    await expectTotal(page, await dbCount(week, { status: ['SUCCESS'] }))
    await expect(page.locator('[data-state="index-limit"]')).toHaveCount(0)
    await expect(page.getByLabel('Time range').locator('option[value="7d"]')).toBeEnabled()
    await expect(page.getByLabel('Time range')).toHaveValue('7d')
  })

  test('a facet that times out says so and suggests a narrower range, while the list, the total and the other facets still show', async ({
    page,
  }) => {
    await page.route('**/api/workflow-facets?*', async (route) => {
      const { search } = new URL(route.request().url())
      const real = await api(admin, 'GET', `/api/workflow-facets${search}`)
      expect(real.status).toBe(200)
      const json = real.json as { facets: Record<string, unknown> }
      json.facets.user = {
        state: 'failed',
        error: 'query_timeout',
        message: 'The query ran longer than the statement timeout.',
      }
      await route.fulfill({ json })
    })
    await signIn(page)
    await openList(page)
    const failed = page.locator('[data-facet="user"] [data-facet-failed="query_timeout"]')
    await expect(failed).toBeVisible()
    await expect(failed).toContainText('took too long')
    await expect(failed).toContainText('narrower time range')
    await expect(page.locator(cards).first()).toBeVisible()
    await expectTotal(page, await dbCount(since24()))
    await expectRail(page, 'status', await dbFacet('status', since24()))
  })
})

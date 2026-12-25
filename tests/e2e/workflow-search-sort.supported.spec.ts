import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { enterPhase, expectPhasesWithinBudget, installProbeNow } from './frame-probe.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wss_${tag}`
const connectionName = `workflow-search-sort-${tag}`
const cards = '[data-workflow-id]'
const hour = 3_600_000
const matching = `srch.${tag}.`
const oldId = (g: number) => `srch-old-${tag}-${g}`

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
let startedAt = 0

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

const shownIds = (page: Page) =>
  page.locator(cards).evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-workflow-id')))

async function dbIds(where: string, values: unknown[], order: string, limit: number) {
  return withClient(adminFor(clone), async (c) => {
    const result = await c.query<{ id: string }>(
      `select workflow_uuid as id from dbos.workflow_status where ${where} order by ${order} limit ${limit}`,
      values,
    )
    return result.rows.map((r) => r.id)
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

async function openList(page: Page, query: string) {
  await page.goto(`/workflows${query}`)
  await expect(page.locator('[data-facet="status"]')).toBeVisible()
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
    await c.query(
      `insert into dbos.workflow_status
         (workflow_uuid, status, name, application_version, application_name, executor_id,
          created_at, updated_at)
       select $1 || '-' || g, case when g % 7 = 0 then 'ERROR' else 'SUCCESS' end,
              $2 || lpad((g % 40)::text, 2, '0'), 'v1', 'app', 'exec-1',
              $3::bigint - g * 1000, $3::bigint - g * 1000
         from generate_series(1, 130) as g`,
      [`srch-${tag}`, matching, startedAt - 60_000],
    )
    await c.query(
      `insert into dbos.workflow_status
         (workflow_uuid, status, name, application_version, application_name, executor_id,
          created_at, updated_at)
       select $1 || '-' || g, 'SUCCESS', $2, 'v1', 'app', 'exec-1',
              $3::bigint - g * 1000, $3::bigint - g * 1000
         from generate_series(1, 3) as g`,
      [`srch-old-${tag}`, `srchold.${tag}`, startedAt - 72 * hour],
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

test.describe('search and sort on the list', () => {
  test.describe.configure({ mode: 'serial' })

  test('sorts by name inside the newest matching workflows and says so', async ({ page }) => {
    await signIn(page)
    await openList(page, `?range=1h&search=${matching}&sort=name`)
    const note = page.locator('[data-state="sorted-within"]')
    await expect(note).toContainText('Sorted within the newest 10,000 matching workflows.')
    const expected = await dbIds(
      'created_at >= $1 and name like $2',
      [startedAt - hour, `${matching}%`],
      'name asc, workflow_uuid asc',
      50,
    )
    await expect.poll(() => shownIds(page), { timeout: 20_000 }).toEqual(expected)
    await expect(page.getByLabel('Sort by')).toHaveValue('name')
  })

  test('sorts descending from the direction button and keeps the rows in the database order', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page, `?range=1h&search=${matching}&sort=name`)
    await page.locator('[data-action="sort-direction"]').click()
    await expect(page).toHaveURL(/dir=desc/)
    const expected = await dbIds(
      'created_at >= $1 and name like $2',
      [startedAt - hour, `${matching}%`],
      'name desc, workflow_uuid asc',
      50,
    )
    await expect.poll(() => shownIds(page), { timeout: 20_000 }).toEqual(expected)
  })

  test('choosing a sort from the select puts it in the address once, after the choice settles', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page, `?range=1h&search=${matching}`)
    const sorts: string[] = []
    await page.route('**/api/workflows?*', async (route) => {
      sorts.push(new URL(route.request().url()).searchParams.get('sort') ?? '')
      await route.continue()
    })
    await page.getByLabel('Sort by').selectOption('status')
    await page.getByLabel('Sort by').selectOption('queue')
    await page.getByLabel('Sort by').selectOption('duration')
    await expect(page).toHaveURL(/sort=duration/)
    expect(sorts.filter((sort) => sort !== '' && sort !== 'duration')).toEqual([])
  })

  test('keeps the search and the sort across a reload through the address', async ({ page }) => {
    await signIn(page)
    await openList(page, `?range=1h&search=${matching}&sort=name&dir=desc`)
    await expect(page.locator(cards).first()).toBeVisible()
    const before = await shownIds(page)
    await page.reload()
    await expect(page.locator(cards).first()).toBeVisible()
    expect(new URL(page.url()).searchParams.get('sort')).toBe('name')
    expect(new URL(page.url()).searchParams.get('dir')).toBe('desc')
    await expect(page.getByLabel('Search workflows')).toHaveValue(matching)
    await expect(page.getByLabel('Sort by')).toHaveValue('name')
    await expect.poll(() => shownIds(page)).toEqual(before)
  })

  test('choosing contains-search moves the range to 1 hour, disables the longer ranges and says why', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page, `?range=7d&search=${matching}`)
    await expect(page.locator(cards).first()).toBeVisible()
    await page.getByLabel('Search match').selectOption('contains')
    await page.locator('[data-action="search"]').click()
    await expect(page).toHaveURL(/match=contains/)
    expect(new URL(page.url()).searchParams.get('range')).toBe('1h')
    const range = page.getByLabel('Time range')
    await expect(range).toHaveValue('1h')
    await expect(range.locator('option[value="24h"]')).toBeDisabled()
    await expect(range.locator('option[value="7d"]')).toBeDisabled()
    await expect(page.locator('[data-state="contains-limit"]')).toContainText(
      'limited to the last 1 hour',
    )
    const expected = await dbIds(
      'created_at >= $1 and name ilike $2',
      [startedAt - hour, `%${matching}%`],
      'created_at desc, workflow_uuid desc',
      50,
    )
    await expect.poll(() => shownIds(page), { timeout: 20_000 }).toEqual(expected)
  })

  test('bounds a name or id prefix by rows without an index, keeps the 7 day range, lists every sibling inside the bound newest first, and finds a whole id', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page, `?range=7d&search=srchold.${tag}`)
    await expect(page.locator('[data-state="prefix-limit"]')).toContainText(
      'no database index serves it',
    )
    const siblings = [oldId(1), oldId(2), oldId(3)]
    await expect.poll(() => shownIds(page), { timeout: 20_000 }).toEqual(siblings)
    await expect(page.getByLabel('Time range')).toHaveValue('7d')
    await openList(page, `?range=7d&search=srch-old-${tag}`)
    await expect.poll(() => shownIds(page), { timeout: 20_000 }).toEqual(siblings)
    await openList(page, `?range=7d&search=${oldId(1)}`)
    await expect.poll(() => shownIds(page), { timeout: 20_000 }).toEqual([oldId(1)])
  })

  test('contains-search keeps the 7 day range once the trigram index exists, and moves a short text to 1 hour', async ({
    page,
  }) => {
    const recheck = async () =>
      expect((await api(admin, 'POST', '/api/index-coverage/recheck')).status).toBe(200)
    await withClient(adminFor(clone), async (c) => {
      await c.query('create extension if not exists pg_trgm')
      await c.query(
        'create index e2e_trigram on dbos.workflow_status using gin (name gin_trgm_ops)',
      )
    })
    try {
      await recheck()
      await signIn(page)
      await openList(page, `?range=7d&search=srchold.${tag}`)
      await expect(page.locator(cards).first()).toBeVisible()
      await page.getByLabel('Search workflows').fill(`hold.${tag}`)
      await page.getByLabel('Search match').selectOption('contains')
      await page.locator('[data-action="search"]').click()
      await expect(page).toHaveURL(/match=contains/)
      const range = page.getByLabel('Time range')
      await expect(range).toHaveValue('7d')
      await expect
        .poll(() => shownIds(page), { timeout: 20_000 })
        .toEqual([oldId(1), oldId(2), oldId(3)])
      await expect(range.locator('option[value="24h"]')).toBeEnabled()
      await expect(page.locator('[data-state="contains-limit"]')).toHaveCount(0)
      await page.getByLabel('Search workflows').fill('ab')
      await page.locator('[data-action="search"]').click()
      await expect(range).toHaveValue('1h')
      await expect(page.locator('[data-state="contains-limit"]')).toContainText('digits in a row')
    } finally {
      await withClient(adminFor(clone), (c) => c.query('drop index dbos.e2e_trigram'))
      await recheck()
    }
  })

  test('blames the search, not the range, when contains-search finds nothing, and clears it', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page, `?range=1h&search=nothing-${tag}&match=contains`)
    const empty = page.locator('[data-state="empty"]')
    await expect(empty).toContainText('No workflows match the search')
    await expect(empty).not.toContainText('wider time range')
    await empty.locator('[data-action="clear-search"]').click()
    await expect(page).not.toHaveURL(/search=/)
    await expect(page.locator(cards).first()).toBeVisible()
  })

  test('stays responsive while a sorted list loads more', async ({ page }) => {
    await signIn(page)
    await openList(page, `?range=1h&search=${matching}&sort=name`)
    await expect(page.locator(cards)).toHaveCount(50)
    await installProbeNow(page, { phase: 'idle', rowSelector: null })
    const phase = (name: string) => enterPhase(page, name)
    await phase('sorted list 50 to 100')
    await page.getByRole('button', { name: 'Load more' }).click()
    await expect(page.locator(cards)).toHaveCount(100)
    await phase('sorted list 100 to 130')
    await page.getByRole('button', { name: 'Load more' }).click()
    await expect(page.locator(cards)).toHaveCount(130)
    await phase('idle')
    await expectPhasesWithinBudget(page, 250)
  })
})

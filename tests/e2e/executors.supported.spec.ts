import { randomBytes } from 'node:crypto'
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
const connectionName = `executors-${tag}`

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''

async function signIn(page: Page) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

async function recentExecutorIds(): Promise<string[]> {
  const rows = await query<{ executor_id: string }>(
    fixture.readOnlyUrl,
    `select distinct executor_id from dbos.workflow_status
      where (created_at >= $1 or started_at_epoch_ms >= $1)
        and executor_id is not null
        and status in ('PENDING', 'SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED')
      order by executor_id`,
    [Date.now() - 3_600_000],
  )
  return rows.map((row) => row.executor_id)
}

test.beforeAll(async () => {
  const id = test.info().project.name.replace(/^ui-supported-/, '')
  const found = stack.fixtures.find((f) => f.id === id)
  if (found === undefined) throw new Error(`the stack has no fixture ${id}`)
  fixture = found
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  admin = await signInApi(uiBase, stack.uiAdmin)
  const saved = await api(admin, 'POST', '/api/connections', {
    name: connectionName,
    readUrl: fixture.readOnlyUrl,
    writeUrl: fixture.writeUrl,
  })
  if (saved.status !== 201) throw new Error(`the connection was not saved: ${saved.text}`)
  connectionId = String(saved.json.id)
  const active = await api(admin, 'PUT', '/api/active-connection', { id: connectionId })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
})

test.afterAll(async () => {
  if (connectionId !== '') await api(admin, 'DELETE', `/api/connections/${connectionId}`)
})

test('the Executors tab states that the list is inferred and not a live registry', async ({
  page,
}) => {
  await signIn(page)
  await page.goto('/executors')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Executors')
  const notice = page.locator('[data-executors-notice]')
  await expect(notice).toContainText('inferred from recent executor ids')
  await expect(notice).toContainText('not a live registry')
})

test('lists exactly the executor ids the database shows for the last hour, or says there are none', async ({
  page,
}) => {
  const expected = await recentExecutorIds()
  if (stack.executors) {
    expect(
      expected.length,
      'executors are running, so workflows carry executor ids',
    ).toBeGreaterThan(0)
  }
  await signIn(page)
  await page.goto('/executors')
  if (expected.length === 0) {
    await expect(page.locator('[data-state="empty"]')).toContainText(
      'No executor ids seen in the last hour',
    )
    await expect(page.locator('[data-executor-id]')).toHaveCount(0)
    return
  }
  await expect(page.locator('[data-executor-id]').first()).toBeVisible()
  const shown = await page
    .locator('[data-executor-id]')
    .evaluateAll((nodes) =>
      [...new Set(nodes.map((n) => n.getAttribute('data-executor-id')))].sort(),
    )
  expect(shown).toEqual(expected)
  await expect(page.locator('[data-state="empty"]')).toHaveCount(0)
})

test('no executor is listed for the unsupported-executor-version', async () => {
  const reply = await api(admin, 'GET', '/api/executors')
  expect(reply.status).toBe(200)
  const versions = (reply.json.executors as { applicationVersion: string | null }[]).map(
    (executor) => executor.applicationVersion,
  )
  expect(versions).not.toContain('unsupported-executor-version')
})

type Seen = { background: boolean }

async function setVisibility(page: Page, state: 'hidden' | 'visible') {
  await page.evaluate((next) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => next })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => next === 'hidden' })
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  }, state)
}

test('refreshes every overview interval in the background and pauses while the tab is hidden', {
  tag: pgIndependent,
}, async ({ page }) => {
  const seen: Seen[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/executors') {
      seen.push({ background: request.headers()['x-background-poll'] === '1' })
    }
  })
  await signIn(page)
  await page.goto('/executors')
  await expect(page.locator('[data-executors-notice]')).toBeVisible()
  expect(seen[0]?.background).toBe(false)
  await expect
    .poll(() => seen.filter((s) => s.background).length, { timeout: 30_000 })
    .toBeGreaterThanOrEqual(2)
  expect(seen.slice(1).every((s) => s.background)).toBe(true)

  await setVisibility(page, 'hidden')
  await page.waitForTimeout(1_000)
  const paused = seen.length
  await page.waitForTimeout(7_000)
  expect(seen.length).toBe(paused)

  await setVisibility(page, 'visible')
  await expect.poll(() => seen.length, { timeout: 15_000 }).toBeGreaterThan(paused)
})

test('says no executor ids were seen when the database has none in the last hour', async ({
  page,
}) => {
  const clone = `exe_${tag}`
  await withClient(stack.adminUrl, (c) =>
    c.query(`create database "${clone}" template "${fixture.frozenDatabase}"`),
  )
  let emptyId = ''
  try {
    await withClient(urlWithDatabase(stack.adminUrl, clone), (c) =>
      c.query('update dbos.workflow_status set executor_id = null'),
    )
    const saved = await api(admin, 'POST', '/api/connections', {
      name: `${connectionName}-empty`,
      readUrl: urlWithDatabase(fixture.frozenReadOnlyUrl, clone),
      writeUrl: urlWithDatabase(fixture.frozenWriteUrl, clone),
    })
    if (saved.status !== 201) throw new Error(`the connection was not saved: ${saved.text}`)
    emptyId = String(saved.json.id)
    const active = await api(admin, 'PUT', '/api/active-connection', { id: emptyId })
    if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
    await signIn(page)
    await page.goto('/executors')
    await expect(page.locator('[data-state="empty"]')).toContainText(
      'No executor ids seen in the last hour',
    )
    await expect(page.locator('[data-executor-id]')).toHaveCount(0)
  } finally {
    if (emptyId !== '') await api(admin, 'DELETE', `/api/connections/${emptyId}`)
    await withClient(stack.adminUrl, (c) =>
      c.query(`drop database if exists "${clone}" with (force)`),
    )
  }
})

import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import {
  enterPhase,
  expectPhasesWithinBudget,
  installProbeOnLoad,
  loadedRunnerRetries,
} from './frame-probe.ts'
import { loadStack, query, withClient } from './support.ts'

const stack = loadStack()
const admin = stack.uiAdmin

const viewerHash =
  '$argon2id$v=19$m=19456,t=2,p=1$xyV5D6LLE/5kIH9TAd3EuA$WXoBuu3WtB6XhwWlsm0dW/fvAHcwXEngEBjivV+LV5o'
const viewer = { username: 'au-viewer', password: 'viewer-password-123' }

const authFixture = stack.fixtures.find((f) => f.id === stack.authFixtureId)
if (authFixture === undefined) throw new Error('the stack has no auth fixture')
const storeUrl = authFixture.storeUrl

const tag = randomBytes(4).toString('hex')

test.use({ timezoneId: 'UTC' })

test.beforeAll(async () => {
  await withClient(storeUrl, (c) =>
    c.query(
      `INSERT INTO users (username, password_hash, role) VALUES ($1, $2, 'viewer')
       ON CONFLICT (username) DO UPDATE SET role = 'viewer', disabled_at = NULL`,
      [viewer.username, viewerHash],
    ),
  )
})

async function signIn(page: Page, who: { username: string; password: string }, path: string) {
  await page.goto(path)
  await expect(page.getByRole('heading', { name: 'Sign in to Pharos' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
}

async function seed(
  actor: string,
  rows: readonly { at: string; action: string; outcome: string; parent?: string }[],
): Promise<string[]> {
  const ids: string[] = []
  for (const row of rows) {
    const inserted = await query<{ id: string }>(
      storeUrl,
      `INSERT INTO audit_log (occurred_at, actor, actor_role, action, outcome, parent_entry_id)
       VALUES ($1::timestamptz, $2, 'operator', $3, $4, $5) RETURNING id::text AS id`,
      [row.at, actor, row.action, row.outcome, row.parent ?? null],
    )
    ids.push(inserted[0]?.id as string)
  }
  return ids
}

async function status(page: Page, method: string, path: string): Promise<number> {
  return page.evaluate(
    async (c: { method: string; path: string }) => {
      const session = (await (await fetch('/api/auth/session')).json()) as { csrfToken: string }
      const response = await fetch(c.path, {
        method: c.method,
        headers: { 'x-csrf-token': session.csrfToken, accept: 'application/json' },
      })
      return response.status
    },
    { method, path },
  )
}

test.describe('the audit log screen', () => {
  test('lists entries newest first with an outcome that is a word and an icon, and filters by actor', async ({
    page,
  }) => {
    const actor = `au-list-${tag}`
    await seed(actor, [
      { at: '2036-04-01T09:00:00Z', action: 'cancel', outcome: 'succeeded' },
      { at: '2036-04-01T10:00:00Z', action: 'cancel', outcome: 'refused' },
      { at: '2036-04-01T11:00:00Z', action: 'resume', outcome: 'failed' },
    ])
    await signIn(page, admin, '/audit-log')
    await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible()
    await expect(page.locator('[data-chain="intact"]')).toContainText(
      'Chain intact through entry #',
    )
    await page.getByLabel('Actor', { exact: true }).fill(actor)
    await page.getByRole('button', { name: 'Apply filters' }).click()
    const rows = page.locator('tbody tr')
    await expect(rows).toHaveCount(3)
    await expect(rows.nth(0)).toContainText('Failed')
    await expect(rows.nth(0)).toContainText('resume')
    await expect(rows.nth(1)).toContainText('Refused')
    await expect(rows.nth(2)).toContainText('Succeeded')
    await expect(rows.nth(2)).toContainText('2036-04-01 09:00:00 UTC')
    for (const outcome of ['failed', 'refused', 'succeeded']) {
      await expect(page.locator(`[data-outcome="${outcome}"] svg`)).toHaveCount(1)
    }
    await page.getByLabel('Action').fill('cancel')
    await page.getByRole('button', { name: 'Apply filters' }).click()
    await expect(rows).toHaveCount(2)
    await page.getByLabel('From (UTC)').fill('2036-04-01T09:30')
    await page.getByRole('button', { name: 'Apply filters' }).click()
    await expect(rows).toHaveCount(1)
    await expect(rows.first()).toContainText('Refused')
  })

  test('shows 100 entries and loads the next 100 on request', async ({ page }) => {
    const actor = `au-page-${tag}`
    await withClient(storeUrl, (c) =>
      c.query(
        `INSERT INTO audit_log (occurred_at, actor, actor_role, action, outcome)
         SELECT '2037-01-01T00:00:00Z'::timestamptz + make_interval(secs => g),
                $1, 'operator', 'page', 'succeeded'
           FROM generate_series(1, 130) AS g`,
        [actor],
      ),
    )
    await signIn(page, admin, '/audit-log')
    await page.getByLabel('Actor', { exact: true }).fill(actor)
    await page.getByRole('button', { name: 'Apply filters' }).click()
    await expect(page.locator('tbody tr')).toHaveCount(100)
    await page.getByRole('button', { name: 'Load the next 100 entries' }).click()
    await expect(page.locator('tbody tr')).toHaveCount(130)
    await expect(page.getByRole('button', { name: 'Load the next 100 entries' })).toHaveCount(0)
  })

  test('links a summary entry to its detail entries', async ({ page }) => {
    const actor = `au-bulk-${tag}`
    const [summary] = await seed(actor, [
      { at: '2038-02-01T09:00:00Z', action: 'bulk-cancel', outcome: 'succeeded' },
    ])
    await seed(actor, [
      { at: '2038-02-01T09:00:01Z', action: 'cancel', outcome: 'succeeded', parent: summary },
      { at: '2038-02-01T09:00:02Z', action: 'cancel', outcome: 'succeeded', parent: summary },
    ])
    await signIn(page, admin, '/audit-log')
    await page.getByLabel('Actor', { exact: true }).fill(actor)
    await page.getByRole('button', { name: 'Apply filters' }).click()
    await expect(page.locator('tbody tr')).toHaveCount(3)
    await page.getByRole('button', { name: 'Show its 2 detail entries' }).click()
    await expect(page.locator('tbody tr')).toHaveCount(2)
    await expect(page.getByLabel('Actor', { exact: true })).toHaveValue('')
    await expect(page.locator('[data-parent-filter]')).toContainText(`summary #${summary}`)
    await expect(page.getByRole('button', { name: `Part of summary #${summary}` })).toHaveCount(2)
  })
})

test.describe('1,000 loaded audit entries', () => {
  test.describe.configure({ retries: loadedRunnerRetries })
  const total = 1000
  const budgetMs = 250

  test('mounting, loading, leaving and filtering them never blocks the page for 250 ms', async ({
    page,
  }) => {
    const actor = `au-load-${tag}-${test.info().retry}`
    await withClient(storeUrl, (c) =>
      c.query(
        `INSERT INTO audit_log (occurred_at, actor, actor_role, action, outcome)
         SELECT '2039-01-01T00:00:00Z'::timestamptz + make_interval(secs => g),
                $1, 'operator', 'load', 'succeeded'
           FROM generate_series(1, ${total}) AS g`,
        [actor],
      ),
    )
    const rows = page.locator('tbody tr')
    const sections = page.getByRole('navigation', { name: 'Sections' })
    await installProbeOnLoad(page, { phase: 'sign-in', rowSelector: 'tbody tr' })
    await signIn(page, admin, '/audit-log')
    await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible()
    const load = async () => {
      await page.getByLabel('Actor', { exact: true }).fill(actor)
      await page.getByRole('button', { name: 'Apply filters' }).click()
      for (let mounted = 100; mounted < total; mounted += 100) {
        await expect(rows).toHaveCount(mounted, { timeout: 60_000 })
        await page.getByRole('button', { name: 'Load the next 100 entries' }).click()
      }
      await expect(rows).toHaveCount(total, { timeout: 60_000 })
    }
    await enterPhase(page, 'loading 1,000 entries')
    await load()
    await enterPhase(page, 'leaving the screen')
    await sections.getByRole('link', { name: 'Queues' }).click()
    await expect(rows).toHaveCount(0)
    await expect(page).toHaveURL(/\/queues/)
    await page.waitForTimeout(1_000)
    await enterPhase(page, 'mounting the loaded entries again')
    await sections.getByRole('link', { name: 'Audit log' }).click()
    await page.getByLabel('Actor', { exact: true }).fill(actor)
    await page.getByRole('button', { name: 'Apply filters' }).click()
    await expect(rows).toHaveCount(total, { timeout: 60_000 })
    await enterPhase(page, 'changing the filter')
    await page.getByLabel('Action').fill('matches-nothing')
    await page.getByRole('button', { name: 'Apply filters' }).click()
    await expect(page.locator('[data-state="empty"]')).toBeVisible()
    await page.waitForTimeout(1_000)
    await enterPhase(page, 'idle')
    await expectPhasesWithinBudget(page, budgetMs)
  })
})

test.describe('who may read or change the audit log', () => {
  test('a viewer has no tab, no page and no API access, and cannot change an entry', async ({
    page,
  }) => {
    const [id] = await seed(`au-viewer-${tag}`, [
      { at: '2039-01-01T00:00:00Z', action: 'keep', outcome: 'succeeded' },
    ])
    await signIn(page, viewer, '/')
    await expect(page.getByRole('link', { name: 'Workflows' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Audit log' })).toHaveCount(0)
    expect(await status(page, 'GET', '/api/audit')).toBe(403)
    expect(await status(page, 'DELETE', `/api/audit/${id}`)).toBe(403)
    await page.goto('/audit-log')
    await expect(page.getByRole('heading', { name: 'Audit log' })).toHaveCount(0)
    const kept = await query(storeUrl, 'SELECT 1 FROM audit_log WHERE id = $1', [id])
    expect(kept).toHaveLength(1)
  })

  test('an admin has no route that edits or deletes an entry', async ({ page }) => {
    const [id] = await seed(`au-admin-${tag}`, [
      { at: '2039-01-02T00:00:00Z', action: 'keep', outcome: 'succeeded' },
    ])
    await signIn(page, admin, '/')
    await expect(page.getByRole('link', { name: 'Audit log' })).toBeVisible()
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const path of ['/api/audit', `/api/audit/${id}`]) {
        const code = await status(page, method, path)
        expect(code, `${method} ${path}`).toBeGreaterThanOrEqual(400)
        expect(code, `${method} ${path}`).toBeLessThan(500)
      }
    }
    expect(await query(storeUrl, 'SELECT 1 FROM audit_log WHERE id = $1', [id])).toHaveLength(1)
  })

  test('the store role the UI runs as cannot update, delete or truncate the log', async () => {
    await withClient(storeUrl, async (c) => {
      for (const sql of [
        `UPDATE audit_log SET actor = 'forged'`,
        'DELETE FROM audit_log',
        'TRUNCATE audit_log',
      ]) {
        await expect(c.query(sql), sql).rejects.toMatchObject({
          code: '42501',
          message: expect.stringMatching(/permission denied/),
        })
      }
    })
  })
})

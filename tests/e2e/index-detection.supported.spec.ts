import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `idxd_${tag}`
const connectionName = `index-detection-${tag}`
const cards = '[data-workflow-id]'
const hour = 3_600_000
const workflowName = `idx.${tag}`
const newId = `idx-${tag}-new`
const oldId = `idx-${tag}-old`

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
let startedAt = 0

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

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

async function openList(page: Page, query = '') {
  await page.goto(`/workflows${query}`)
  await expect(page.locator('[data-facet="status"]')).toBeVisible()
  await expect(page.locator('[data-facet="status"] li').first()).toBeVisible()
}

async function ddl(statement: string) {
  await withClient(adminFor(clone), (c) => c.query(statement))
}

async function recheck(page: Page) {
  const answered = page.waitForResponse(
    (response) =>
      response.url().includes('/api/index-coverage/recheck') &&
      response.request().method() === 'POST',
  )
  await page.locator('[data-action="recheck-indexes"]').click()
  expect((await answered).status()).toBe(200)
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
    for (const [workflowId, createdAt] of [
      [newId, startedAt - 5 * 60_000],
      [oldId, startedAt - 72 * hour],
    ] as const) {
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, application_version, application_name, executor_id,
            created_at, updated_at)
         values ($1, 'SUCCESS', $2, $3, $4, $5, $6, $6)`,
        [workflowId, workflowName, `ver-${tag}`, `app-${tag}`, `exec-${tag}`, createdAt],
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

test.describe('index detection lifts and restores the 50,000 row bound', () => {
  test.describe.configure({ mode: 'serial' })

  test('creating the index lifts the bound after a recheck, and dropping it restores the bound', async ({
    page,
  }) => {
    await signIn(page)
    await openList(page, '?range=7d')
    await page.locator(`[data-facet="name"] [data-facet-value="${workflowName}"] input`).click()

    const limit = page.locator('[data-state="index-limit"]')
    await expect(limit).toBeVisible()
    await expect(limit).toContainText('workflow name')
    await expect(limit).toContainText('no database index')
    await expect(limit).toHaveAttribute('data-bounded', 'true')
    await expect(page.getByLabel('Time range').locator('option[value="7d"]')).toBeEnabled()
    await expect.poll(() => shownIds(page)).toEqual([newId, oldId])

    await ddl('create index idx_check_by_name on dbos.workflow_status (name, created_at desc)')
    await recheck(page)

    const lifted = page.locator('[data-state="index-lifted"]')
    await expect(lifted).toBeVisible()
    await expect(lifted).toContainText('is not limited')
    await expect(limit).toHaveCount(0)
    await expect(page).toHaveURL(/range=7d/)
    await expect(page.getByLabel('Time range')).toHaveValue('7d')
    await expect.poll(() => shownIds(page)).toEqual([newId, oldId])

    await page.goto(
      `/workflows?range=custom&from=${startedAt - 100 * hour}&to=${Date.now() + 60_000}&name=${encodeURIComponent(workflowName)}`,
    )
    await expect(page.locator('[data-state="index-lifted"]')).toBeVisible()
    await expect(page.locator('[data-state="index-limit"]')).toHaveCount(0)
    await expect.poll(() => shownIds(page)).toEqual([newId, oldId])

    await ddl('drop index dbos.idx_check_by_name')
    await recheck(page)

    await expect(limit).toBeVisible()
    await expect(limit).toContainText('no database index')
    await expect(limit).toHaveAttribute('data-bounded', 'true')
    await expect(lifted).toHaveCount(0)
    await expect(page.getByLabel('Time range')).toHaveValue('custom')
    await expect.poll(() => shownIds(page)).toEqual([newId, oldId])
  })

  test('an index that is not valid does not lift the bound', async ({ page }) => {
    await withClient(adminFor(clone), (c) =>
      c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, application_version, application_name, executor_id, created_at, updated_at)
         values ($1, 'SUCCESS', $2, $3, $4, $5, 7, 7), ($6, 'SUCCESS', $2, $3, $4, $5, 7, 7)`,
        [`dup-${tag}-1`, `dup.${tag}`, `ver-${tag}`, `app-${tag}`, `exec-${tag}`, `dup-${tag}-2`],
      ),
    )
    await expect(
      ddl(
        'create unique index concurrently idx_check_invalid on dbos.workflow_status (application_version, created_at)',
      ),
    ).rejects.toThrow(/could not create unique index/)
    await signIn(page)
    await openList(page, '?range=7d')
    await page
      .locator(`[data-facet="applicationVersion"] [data-facet-value="ver-${tag}"] input`)
      .click()
    await recheck(page)
    await expect(page.locator('[data-state="index-limit"]')).toBeVisible()
    await expect(page.locator('[data-state="index-lifted"]')).toHaveCount(0)
    await ddl('drop index dbos.idx_check_invalid')
  })
})

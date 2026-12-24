import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wfd_${tag}`
const connectionName = `workflow-detail-${tag}`
const pane = '[data-pane="selected"]'
const cardOf = (id: string) => `[data-workflow-id="${id}"]`

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
let startedAt = 0

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

type Seed = {
  key: string
  status: string
  serialization: string | null
  error?: string | null
  attempts?: number
  queue?: string | null
  ageMs?: number
  finished?: boolean
}

const idOf = (key: string) => `det-${tag}-${key}`

const tsError = JSON.stringify({
  json: { name: 'Error', message: `card declined ${tag}` },
  __dbos_serializer: 'superjson',
})
const hiddenId = `det-${tag}-hidden${String.fromCodePoint(0x200b)}${String.fromCodePoint(0x202e)}id`
const oddIds = ['..', 'back\\slash', 'literal%41', 'a/b']

const seeds: Seed[] = [
  { key: 'ok-py', status: 'SUCCESS', serialization: 'py_pickle', queue: 'payments', ageMs: 5_000 },
  {
    key: 'ts-failed',
    status: 'ERROR',
    serialization: 'js_superjson',
    error: tsError,
    attempts: 3,
    ageMs: 6_000,
  },
  {
    key: 'py-failed',
    status: 'ERROR',
    serialization: 'py_pickle',
    error: 'gASVBQAAAAAAAACMAXiULg==',
    attempts: 2,
    ageMs: 7_000,
  },
  { key: 'ok-ts', status: 'SUCCESS', serialization: 'js_superjson', ageMs: 8_000 },
  { key: 'portable', status: 'SUCCESS', serialization: 'portable_json', ageMs: 9_000 },
  { key: 'untagged', status: 'SUCCESS', serialization: null, ageMs: 10_000 },
  { key: 'doomed', status: 'SUCCESS', serialization: null, ageMs: 11_000 },
  {
    key: 'running',
    status: 'PENDING',
    serialization: 'js_superjson',
    finished: false,
    ageMs: 12_000,
  },
  { key: 'old', status: 'SUCCESS', serialization: 'py_pickle', ageMs: 3 * 86_400_000 },
]

async function insertSeeds() {
  await withClient(adminFor(clone), async (c) => {
    for (const seed of seeds) {
      const createdAt = startedAt - (seed.ageMs ?? 0)
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name,
            executor_id, created_at, updated_at, started_at_epoch_ms, completed_at,
            serialization, error, recovery_attempts)
         values ($1, $2, $3, $4, 'detail-v3', 'detail-app', 'exec-detail', $5, $5, $6, $7, $8, $9, $10)`,
        [
          idOf(seed.key),
          seed.status,
          `detail.${seed.key}`,
          seed.queue ?? null,
          createdAt,
          createdAt + 5,
          seed.finished === false ? null : createdAt + 1_705,
          seed.serialization,
          null,
          seed.attempts ?? 1,
        ],
      )
      if (seed.error !== undefined && seed.error !== null) {
        await c.query('insert into dbos.workflow_output (workflow_uuid, error) values ($1, $2)', [
          idOf(seed.key),
          seed.error,
        ])
      }
    }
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

async function overflow(page: Page) {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
}

async function box(page: Page, selector: string) {
  const found = await page.locator(selector).first().boundingBox()
  if (found === null) throw new Error(`${selector} has no box on the page`)
  return found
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
  await insertSeeds()
  await withClient(adminFor(clone), async (c) => {
    for (const id of [...oddIds, hiddenId]) {
      await c.query(
        `insert into dbos.workflow_status (workflow_uuid, status, name, created_at, updated_at, serialization)
         values ($1, 'SUCCESS', 'detail.odd', $2, $2, 'py_pickle')`,
        [id, startedAt - 20_000],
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

test.describe('the workflow detail pane', () => {
  test.describe.configure({ mode: 'serial' })
  test.use({ viewport: { width: 1440, height: 900 } })

  test('opens beside the list when a card is selected, with the facts from the database', async ({
    page,
  }) => {
    await signIn(page)
    await page.goto('/workflows')
    await expect(page.locator('[data-pane="empty"]')).toContainText('Select a workflow')
    await page.locator(cardOf(idOf('ok-py'))).click()

    await expect(page).toHaveURL(new RegExp(`workflow=${idOf('ok-py')}`))
    const selected = page.locator(pane)
    await expect(selected).toBeVisible()
    await expect(selected.locator('[data-status]').first()).toHaveText(/SUCCESS/)
    await expect(selected.getByRole('heading', { name: 'detail.ok-py' })).toBeVisible()
    await expect(selected.locator('[data-selected-id]')).toHaveText(idOf('ok-py'))

    const row = await withClient(adminFor(clone), async (c) => {
      const result = await c.query<{
        queue_name: string
        application_name: string
        application_version: string
        executor_id: string
      }>(
        'select queue_name, application_name, application_version, executor_id from dbos.workflow_status where workflow_uuid = $1',
        [idOf('ok-py')],
      )
      return result.rows[0]
    })
    await expect(selected.locator('[data-chip="queue"]')).toContainText(String(row?.queue_name))
    await expect(selected.locator('[data-chip="application"]')).toContainText(
      String(row?.application_name),
    )
    await expect(selected.locator('[data-chip="version"]')).toContainText(
      String(row?.application_version),
    )
    await expect(selected.locator('[data-chip="executor"]')).toContainText(String(row?.executor_id))
    await expect(selected.locator('[data-chip="age"]')).toContainText('ago')
    await expect(selected.locator('[data-chip="duration"]')).toContainText('1.7 s')

    await expect(selected.locator('[data-slot="actions"] [data-action]')).toHaveCount(5)
    await expect(selected.getByRole('tab')).toHaveCount(5)
    await expect(selected.locator('[data-slot="tab-panel"]')).toBeVisible()

    const list = await box(page, '[aria-label="Workflows, newest first"]')
    const detail = await box(page, pane)
    const facets = await box(page, '[data-pane="facets"]')
    expect(facets.x + facets.width).toBeLessThanOrEqual(list.x)
    expect(list.x + list.width).toBeLessThanOrEqual(detail.x)
  })

  test('keeps the selection in the address, so a deep link opens the same workflow even outside the list', async ({
    page,
    context,
  }) => {
    await signIn(page)
    await page.goto(`/workflows?workflow=${idOf('ok-ts')}`)
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('ok-ts'))
    await expect(page.locator(cardOf(idOf('ok-ts')))).toHaveAttribute('data-selected', 'true')

    const other = await context.newPage()
    await other.goto(`/workflows?workflow=${idOf('old')}`)
    await expect(other.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('old'))
    await expect(other.locator(pane)).toContainText('detail.old')
    await expect(other.locator(cardOf(idOf('old')))).toHaveCount(0)

    await page.getByRole('button', { name: 'Clear the selection' }).click()
    await expect(page).not.toHaveURL(/workflow=/)
    await expect(page.locator('[data-pane="empty"]')).toBeVisible()
  })

  test('copies the id with one click', async ({ page, context }) => {
    await signIn(page)
    await page.goto(`/workflows?workflow=${idOf('ok-py')}`)
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(page.url()).origin,
    })
    await expect(page.locator(pane)).toBeVisible()
    await page.evaluate(() => navigator.clipboard.writeText('nothing copied yet'))
    await page.getByRole('button', { name: 'Copy workflow id' }).click()
    await expect(page.getByRole('button', { name: 'Copy workflow id' })).toContainText('Copied')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(idOf('ok-py'))
  })

  test('warns before copying an id that holds invisible characters, and copies it on the second click', async ({
    page,
    context,
  }) => {
    await signIn(page)
    await page.goto(`/workflows?${new URLSearchParams({ workflow: hiddenId })}`)
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(page.url()).origin,
    })
    await expect(page.locator(pane)).toBeVisible()
    await page.evaluate(() => navigator.clipboard.writeText('nothing copied yet'))
    await page.getByRole('button', { name: 'Copy workflow id', exact: true }).click()
    const warning = page.locator('[data-copy-warning]')
    await expect(warning).toContainText(`det-${tag}-hidden⟨U+200B⟩⟨U+202E⟩id`)
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('nothing copied yet')

    await page.getByRole('button', { name: 'Copy workflow id anyway' }).click()
    await expect(page.getByRole('button', { name: 'Copy workflow id' })).toContainText('Copied')
    await expect(warning).toHaveCount(0)
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(hiddenId)
  })

  test('shows the error and the attempts prominently at the top for a failed workflow', async ({
    page,
  }) => {
    await signIn(page)
    await page.goto(`/workflows?workflow=${idOf('ts-failed')}`)
    const selected = page.locator(pane)
    const failure = selected.locator('[data-failure]')
    await expect(failure).toContainText('Failed')
    await expect(failure).toContainText(`card declined ${tag}`)
    await expect(failure.locator('[data-attempts]')).toHaveText('3 attempts')
    await expect(selected.locator('[data-status]').first()).toHaveText(/ERROR/)
    const failureBox = await box(page, `${pane} [data-failure]`)
    const chipsBox = await box(page, `${pane} [data-chip="queue"]`)
    expect(failureBox.y + failureBox.height).toBeLessThanOrEqual(chipsBox.y)

    await page.goto(`/workflows?workflow=${idOf('ok-ts')}`)
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('ok-ts'))
    await expect(page.locator('[data-failure]')).toHaveCount(0)
  })

  test('labels a pickled error and does not decode it', async ({ page }) => {
    await signIn(page)
    await page.goto(`/workflows?workflow=${idOf('py-failed')}`)
    const failure = page.locator(`${pane} [data-failure]`)
    await expect(failure).toContainText('pickled, not decoded')
    await expect(failure).toContainText('24 bytes')
    await expect(failure.locator('[data-attempts]')).toHaveText('2 attempts')
    await expect(failure).not.toContainText('gASV')
  })

  test('names the language only when the stored format proves it', async ({ page }) => {
    await signIn(page)
    const stored = await withClient(adminFor(clone), async (c) => {
      const result = await c.query<{ workflow_uuid: string; serialization: string | null }>(
        'select workflow_uuid, serialization from dbos.workflow_status where workflow_uuid like $1',
        [`det-${tag}-%`],
      )
      return new Map(result.rows.map((r) => [r.workflow_uuid, r.serialization]))
    })
    const expected: [string, string, string | null][] = [
      ['ok-py', 'Python', 'py_pickle'],
      ['ok-ts', 'TypeScript', 'js_superjson'],
      ['portable', 'language unknown', 'portable_json'],
      ['untagged', 'language unknown', null],
    ]
    for (const [key, words, serialization] of expected) {
      expect(stored.get(idOf(key)), key).toBe(serialization)
      await page.goto(`/workflows?workflow=${idOf(key)}`)
      const chip = page.locator(`${pane} [data-chip="language"]`)
      await expect(chip).toContainText(words)
      if (words === 'language unknown') {
        await expect(chip).not.toContainText(/Python|TypeScript/)
      }
    }
  })

  test('opens the real failed workflow of each language the SDK wrote, from the output table', async ({
    page,
  }) => {
    await signIn(page)
    const real = await withClient(adminFor(clone), async (c) => {
      const result = await c.query<{
        id: string
        app: string
        serialization: string | null
        in_output: boolean
      }>(
        `select w.workflow_uuid as id, w.application_name as app, w.serialization,
                (o.error is not null) as in_output
           from dbos.workflow_status w
           left join dbos.workflow_output o on o.workflow_uuid = w.workflow_uuid
          where w.name = 'fails_at_step' and w.status = 'ERROR'
            and coalesce(o.error, w.error) is not null
          order by w.application_name, w.created_at desc`,
      )
      return result.rows
    })
    const python = real.find((r) => r.app === 'orders-py')
    const typescript = real.find((r) => r.app === 'billing-ts')
    if (python === undefined || typescript === undefined) {
      throw new Error('the fixture has no failed fails_at_step workflow for both languages')
    }
    expect(python.serialization).toBe('py_pickle')
    expect(typescript.serialization).toBe('js_superjson')

    await page.goto(`/workflows?workflow=${typescript.id}`)
    const tsFailure = page.locator(`${pane} [data-failure]`)
    await expect(tsFailure).toContainText('payment declined for order 7')
    await expect(tsFailure).not.toContainText('No error text is stored')
    await expect(tsFailure.locator('[data-attempts]')).toBeVisible()
    await expect(page.locator(`${pane} [data-chip="language"]`)).toContainText('TypeScript')

    await page.goto(`/workflows?workflow=${python.id}`)
    const pyFailure = page.locator(`${pane} [data-failure]`)
    await expect(pyFailure).toContainText('pickled, not decoded')
    await expect(pyFailure).not.toContainText('No error text is stored')
    await expect(page.locator(`${pane} [data-chip="language"]`)).toContainText('Python')
  })

  test('opens ids that a path segment could not carry', async ({ page }) => {
    await signIn(page)
    for (const id of oddIds) {
      await page.goto(`/workflows?${new URLSearchParams({ workflow: id })}`)
      await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(id)
      await expect(page.locator(pane)).toContainText('detail.odd')
    }
  })

  test('refreshes a running workflow in the background, keeps the last detail when a refresh fails, and a retry is a foreground read', async ({
    page,
  }) => {
    const seen: { background: boolean }[] = []
    let failing = false
    await page.route('**/api/workflow-detail?*', async (route) => {
      if (failing) {
        await route.abort('failed')
        return
      }
      seen.push({ background: route.request().headers()['x-background-poll'] === '1' })
      await route.continue()
    })
    await signIn(page)
    await page.goto(`/workflows?workflow=${idOf('running')}`)
    await expect(page.locator(pane)).toContainText('detail.running')
    await expect.poll(() => seen.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2)
    expect(seen[0]?.background).toBe(false)
    expect(seen[1]?.background).toBe(true)

    failing = true
    const stale = page.locator(`${pane} [data-state="stale"]`)
    await expect(stale).toContainText('The refresh failed.', { timeout: 30_000 })
    await expect(page.locator(pane)).toContainText('detail.running')
    failing = false
    const before = seen.length
    await stale.getByRole('button', { name: 'Try again' }).click()
    await expect(stale).toHaveCount(0)
    expect(seen.slice(before)[0]?.background).toBe(false)
  })

  test('says a workflow deleted in the meantime no longer exists', async ({ page }) => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route('**/api/workflows?*', async (route) => {
      if (route.request().headers()['x-background-poll'] === '1') await held
      await route.continue()
    })
    await signIn(page)
    await page.goto('/workflows')
    await expect(page.locator(cardOf(idOf('doomed')))).toBeVisible()
    await withClient(adminFor(clone), (c) =>
      c.query('delete from dbos.workflow_status where workflow_uuid = $1', [idOf('doomed')]),
    )
    await page.locator(cardOf(idOf('doomed'))).click()
    const missing = page.locator('[data-pane="missing"]')
    await expect(missing).toContainText('This workflow no longer exists')
    await expect(missing.locator('[data-selected-id]')).toHaveText(idOf('doomed'))
    await expect(page.locator(pane)).toHaveCount(0)
    release()

    await page.goto(`/workflows?workflow=never-existed-${tag}`)
    await expect(page.locator('[data-pane="missing"]')).toContainText('no longer exists')
    await page.getByRole('button', { name: 'Clear the selection' }).first().click()
    await expect(page.locator('[data-pane="empty"]')).toBeVisible()
  })
})

test.describe('the columns at two widths', () => {
  test.describe.configure({ mode: 'serial' })

  test.describe('at 1440 px', () => {
    test.use({ viewport: { width: 1440, height: 900 } })

    test('shows three columns and no horizontal scroll', async ({ page }, testInfo) => {
      await signIn(page)
      await page.goto(`/workflows?workflow=${idOf('ts-failed')}`)
      await expect(page.locator(pane)).toBeVisible()
      await expect(page.locator('[data-pane="facets"]')).toBeVisible()
      await expect(page.locator(cardOf(idOf('ok-py')))).toBeVisible()
      expect(await overflow(page)).toBeLessThanOrEqual(0)
      await expect(page.getByRole('button', { name: 'Filters' })).toBeHidden()
      await testInfo.attach('workflow-detail-1440', {
        body: await page.screenshot({ fullPage: true }),
        contentType: 'image/png',
      })
    })
  })

  test.describe('at 390 px', () => {
    test.use({ viewport: { width: 390, height: 844 } })

    test('collapses to the list, and opens the detail and the filters as panels without scrolling sideways', async ({
      page,
    }, testInfo) => {
      await signIn(page)
      await page.goto('/workflows')
      await expect(page.locator(cardOf(idOf('ts-failed')))).toBeVisible()
      await expect(page.locator('[data-pane="facets"]')).toBeHidden()
      await expect(page.locator('[data-pane="empty"]')).toBeHidden()
      expect(await overflow(page)).toBeLessThanOrEqual(0)
      await testInfo.attach('workflow-list-390', {
        body: await page.screenshot({ fullPage: true }),
        contentType: 'image/png',
      })

      await page.locator(cardOf(idOf('ts-failed'))).click()
      await expect(page.locator(pane)).toBeVisible()
      await expect(page.locator(cardOf(idOf('ok-py')))).toBeHidden()
      await expect(page.locator(`${pane} [data-failure]`)).toContainText(`card declined ${tag}`)
      expect(await overflow(page)).toBeLessThanOrEqual(0)
      await testInfo.attach('workflow-detail-390', {
        body: await page.screenshot({ fullPage: true }),
        contentType: 'image/png',
      })

      await page.getByRole('button', { name: 'Clear the selection' }).click()
      await expect(page.locator(cardOf(idOf('ok-py')))).toBeVisible()
      await expect(page.locator(pane)).toBeHidden()

      await page.getByRole('button', { name: 'Filters' }).click()
      await expect(page.locator('[data-pane="facets"]')).toBeVisible()
      await expect(page.locator(cardOf(idOf('ok-py')))).toBeHidden()
      expect(await overflow(page)).toBeLessThanOrEqual(0)
      await testInfo.attach('workflow-filters-390', {
        body: await page.screenshot({ fullPage: true }),
        contentType: 'image/png',
      })

      await page.getByRole('button', { name: 'Back to the list' }).click()
      await expect(page.locator(cardOf(idOf('ok-py')))).toBeVisible()
    })

    test('starts the first card above 360 px, hides the bulk bar until a row is selected, and gives every checkbox a hit area of 24 by 24 px', async ({
      page,
    }) => {
      await signIn(page)
      await page.goto('/workflows')
      const first = await page.locator('[data-workflow-id]').first().boundingBox()
      if (first === null) throw new Error('the first workflow card has no box on the page')
      expect(first.y).toBeLessThan(360)
      await expect(page.getByRole('region', { name: 'Bulk actions' })).toBeHidden()

      const hitAreas = async (selector: string) =>
        page.locator(selector).evaluateAll((nodes) =>
          nodes.map((node) => {
            const box = (node.closest('label') ?? node).getBoundingClientRect()
            return Math.min(box.width, box.height)
          }),
        )
      const rows = await hitAreas('[data-select-workflow]')
      expect(rows.length).toBeGreaterThan(0)
      for (const size of rows) expect(size).toBeGreaterThanOrEqual(24)

      await page.getByRole('button', { name: 'Filters' }).click()
      await expect(page.locator('[data-pane="facets"]')).toBeVisible()
      const facets = await hitAreas('[data-pane="facets"] input[type="checkbox"]')
      expect(facets.length).toBeGreaterThan(0)
      for (const size of facets) expect(size).toBeGreaterThanOrEqual(24)
    })
  })
})

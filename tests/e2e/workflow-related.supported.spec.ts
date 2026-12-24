import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wfr_${tag}`
const connectionName = `workflow-related-${tag}`
const pane = '[data-pane="selected"]'
const related = `${pane} [data-related-panel]`

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
let startedAt = 0

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)
const idOf = (key: string) => `rel-${tag}-${key}`

const languages = [
  ['Python', 'orders-py'],
  ['TypeScript', 'billing-ts'],
] as const

const ageMs = 30_000

async function insertSeeds() {
  await withClient(adminFor(clone), async (c) => {
    const createdAt = startedAt - ageMs
    const rows: [string, string | null, string | null, string][] = [
      ['alone', null, null, 'no_relatives'],
      ['orphan', idOf('gone-parent'), idOf('gone-source'), 'orphaned'],
      ['top', null, null, 'top_level'],
      ['middle', idOf('top'), null, 'middle_level'],
      ['bottom', idOf('middle'), null, 'bottom_level'],
      ['copy', null, idOf('top'), 'copied'],
      ['delparent', null, null, 'delete_parent'],
      ['delchild', idOf('delparent'), null, 'delete_child'],
    ]
    let offset = 0
    for (const [key, parent, source, name] of rows) {
      offset += 1
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, application_version, application_name, executor_id,
            created_at, updated_at, started_at_epoch_ms, completed_at, parent_workflow_id, forked_from)
         values ($1, 'SUCCESS', $2, 'related-v1', 'related-app', 'exec-related', $3, $3, $3, $3, $4, $5)`,
        [idOf(key), name, createdAt + offset, parent, source],
      )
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

async function open(page: Page, workflowId: string) {
  await page.goto(`/workflows?workflow=${encodeURIComponent(workflowId)}`)
  await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(workflowId)
}

async function openRelated(page: Page, workflowId: string) {
  await open(page, workflowId)
  await page.getByRole('tab', { name: 'Related', exact: true }).click()
  await expect(page.locator(related)).toBeVisible()
}

const section = (page: Page, name: string) =>
  page.locator(`${related} [data-related-section="${name}"]`)

async function fanOutOf(application: string): Promise<{ id: string; children: number }> {
  const rows = await withClient(adminFor(clone), async (c) => {
    const result = await c.query<{ id: string; n: string }>(
      `select parent_workflow_id as id, count(*) as n
         from dbos.workflow_status
        where application_name = $1 and parent_workflow_id is not null
        group by parent_workflow_id
        order by count(*) desc
        limit 1`,
      [application],
    )
    return result.rows
  })
  const found = rows[0]
  if (found === undefined) {
    throw new Error(`the fixture has no workflow with children in ${application}`)
  }
  return { id: found.id, children: Number(found.n) }
}

async function forkOf(application: string): Promise<{ id: string; source: string }> {
  const rows = await withClient(adminFor(clone), async (c) => {
    const result = await c.query<{ id: string; source: string }>(
      `select workflow_uuid as id, forked_from as source
         from dbos.workflow_status
        where application_name = $1 and forked_from is not null
        order by created_at
        limit 1`,
      [application],
    )
    return result.rows
  })
  const found = rows[0]
  if (found === undefined) {
    throw new Error(`the fixture has no forked workflow in ${application}`)
  }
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

test.describe('the related tab', () => {
  test.describe.configure({ mode: 'serial' })
  test.use({ viewport: { width: 1440, height: 900 } })

  test('is enabled and shows a clear empty state for a workflow with no relatives', async ({
    page,
  }) => {
    await signIn(page)
    await open(page, idOf('alone'))
    await expect(page.getByRole('tab', { name: 'Related', exact: true })).toBeEnabled()
    await page.getByRole('tab', { name: 'Related', exact: true }).click()
    await expect(section(page, 'parent')).toContainText(
      'This workflow was not started by another workflow.',
    )
    await expect(section(page, 'children')).toContainText(
      'No workflow records this one as its parent.',
    )
    await expect(section(page, 'fork-source')).toContainText(
      'This workflow was not forked from another workflow.',
    )
    await expect(section(page, 'forks')).toContainText(
      'No workflow has been forked directly from this one.',
    )
    await expect(page.locator(`${related} [data-related-row]`)).toHaveCount(0)
  })

  test('lists the parent chain with links, and a click selects the related workflow', async ({
    page,
  }) => {
    await signIn(page)
    await openRelated(page, idOf('bottom'))
    const parent = section(page, 'parent')
    await expect(parent.locator('[data-related-row]')).toHaveCount(2)
    await expect(parent.locator('[data-related-row]').first()).toHaveAttribute(
      'data-related-row',
      idOf('middle'),
    )
    await parent.getByRole('link', { name: idOf('middle') }).click()
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('middle'))
    await expect(page.locator(`${pane} [data-selected-id]`)).toBeFocused()
    await page.getByRole('tab', { name: 'Related', exact: true }).click()
    await expect(section(page, 'children').locator('[data-related-row]')).toHaveCount(1)
    await expect(section(page, 'children')).toContainText(idOf('bottom'))
  })

  test('no longer lists a deleted child when the parent is opened again', async ({ page }) => {
    test.skip(fixture.schemaVersion < 126, 'actions need DBOS schema 126 or newer')
    await signIn(page)
    await openRelated(page, idOf('delparent'))
    const children = section(page, 'children')
    await expect(children.locator(`[data-related-row="${idOf('delchild')}"]`)).toHaveCount(1)
    await children.getByRole('link', { name: idOf('delchild') }).click()
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('delchild'))
    const selected = page.locator(pane)
    await selected.locator('[data-action="delete"]').click()
    const confirm = selected.locator('[data-confirm="delete"]')
    await confirm.getByRole('button', { name: 'Confirm: permanently delete 1 workflow' }).click()
    await expect(page.locator('[data-pane="missing"]')).toBeVisible()
    await page.goBack()
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('delparent'))
    await page.getByRole('tab', { name: 'Related', exact: true }).click()
    await expect(section(page, 'children')).toContainText(
      'No workflow records this one as its parent.',
    )
    await expect(section(page, 'children').locator('[data-related-row]')).toHaveCount(0)
  })

  test('shows a parent and a fork source that were deleted by id with a label and no error', async ({
    page,
  }) => {
    await signIn(page)
    await openRelated(page, idOf('orphan'))
    for (const [name, key] of [
      ['parent', 'gone-parent'],
      ['fork-source', 'gone-source'],
    ] as const) {
      const row = section(page, name).locator(`[data-related-row="${idOf(key)}"]`)
      await expect(row).toContainText(idOf(key))
      await expect(row).toContainText('no longer exists')
      await expect(row.getByRole('link')).toHaveCount(0)
    }
    await expect(page.locator(`${related} [role="alert"]`)).toHaveCount(0)
  })

  test('links a fork to the workflow it was forked from and back to the forks of that one', async ({
    page,
  }) => {
    await signIn(page)
    await openRelated(page, idOf('copy'))
    await expect(section(page, 'fork-source').locator('[data-related-row]')).toHaveCount(1)
    await section(page, 'fork-source')
      .getByRole('link', { name: idOf('top') })
      .click()
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('top'))
    await page.getByRole('tab', { name: 'Related', exact: true }).click()
    await expect(section(page, 'forks')).toContainText(idOf('copy'))
  })

  for (const [label, application] of languages) {
    test.describe(`the real ${label} workflows of the fixture`, () => {
      test('shows the fork made through DBOS with its source, and the source with its forks', async ({
        page,
      }) => {
        await signIn(page)
        const fork = await forkOf(application)
        await openRelated(page, fork.id)
        await expect(
          section(page, 'fork-source').locator(`[data-related-row="${fork.source}"]`),
        ).toHaveCount(1)
        await open(page, fork.source)
        await page.getByRole('tab', { name: 'Related', exact: true }).click()
        await expect(section(page, 'forks').locator(`[data-related-row="${fork.id}"]`)).toHaveCount(
          1,
        )
      })

      test('pages the 300 children of a fan-out 200 at a time with the total, and stays responsive', async ({
        page,
      }) => {
        await signIn(page)
        const fan = await fanOutOf(application)
        expect(fan.children).toBeGreaterThanOrEqual(300)
        await openRelated(page, fan.id)

        const shown = section(page, 'children').locator('[data-related-shown]')
        await expect(shown).toHaveAttribute('data-related-shown', '200')
        await expect(shown).toHaveAttribute('data-related-total', String(fan.children))
        await expect(shown).toContainText(
          `Showing 200 of ${fan.children.toLocaleString('en-US')} child workflows`,
        )
        await expect(section(page, 'children').locator('[data-related-row]')).toHaveCount(200)

        await page.evaluate(() => {
          const probe = { phase: 'idle', worst: {} as Record<string, number> }
          ;(window as unknown as { __probe: typeof probe }).__probe = probe
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              probe.worst[probe.phase] = Math.max(probe.worst[probe.phase] ?? 0, entry.duration)
            }
          }).observe({ type: 'longtask', buffered: false })
        })
        const phase = (name: string) =>
          page.evaluate((next) => {
            ;(window as unknown as { __probe: { phase: string } }).__probe.phase = next
          }, name)
        await phase('children 200 to 300')
        await page.getByRole('button', { name: 'Load more child workflows' }).click()
        await expect(shown).toHaveAttribute('data-related-shown', String(fan.children))
        await expect(section(page, 'children').locator('[data-related-row]')).toHaveCount(
          fan.children,
        )
        await expect(page.getByRole('button', { name: 'Load more child workflows' })).toHaveCount(0)
        await phase('leaving for the timeline tab')
        await page.getByRole('tab', { name: 'Timeline', exact: true }).click()
        await expect(page.locator(`${pane} [data-steps-panel]`)).toBeVisible()
        await phase('mounting all cached children on coming back to the related tab')
        await page.getByRole('tab', { name: 'Related', exact: true }).click()
        await expect(section(page, 'children').locator('[data-related-row]')).toHaveCount(
          fan.children,
        )
        await phase('idle')
        const worst = await page.evaluate(
          () => (window as unknown as { __probe: { worst: Record<string, number> } }).__probe.worst,
        )
        for (const [name, duration] of Object.entries(worst)) {
          expect(duration, `the longest task while "${name}"`).toBeLessThan(250)
        }
      })

      test('shows a fork made from the pane in the Forks section without a reload, where actions exist', async ({
        page,
      }) => {
        await signIn(page)
        const source = await withClient(adminFor(clone), async (c) => {
          const result = await c.query<{ id: string }>(
            `select w.workflow_uuid as id
               from dbos.workflow_status w
              where w.application_name = $1 and w.name = 'process_order' and w.status = 'SUCCESS'
                and not exists (select 1 from dbos.workflow_status f where f.forked_from = w.workflow_uuid)
              order by w.created_at desc
              limit 1`,
            [application],
          )
          return result.rows[0]
        })
        if (source === undefined) throw new Error(`no unforked process_order in ${application}`)
        await openRelated(page, source.id)
        await expect(section(page, 'forks')).toContainText(
          'No workflow has been forked directly from this one.',
        )
        const selected = page.locator(pane)
        if (fixture.schemaVersion < 126) {
          await expect(selected.locator('[data-action="fork"]')).toBeDisabled()
          await expect(selected.locator('[data-reason="fork"]')).toHaveText(
            `Actions need DBOS schema 126 or newer; this database is at ${fixture.schemaVersion}. Reads still work.`,
          )
          await expect(section(page, 'forks')).toContainText(
            'No workflow has been forked directly from this one.',
          )
          return
        }
        await selected.locator('[data-action="fork"]').click()
        const confirm = selected.locator('[data-confirm="fork"]')
        await expect(confirm.locator('[data-affected]')).toBeVisible()
        await confirm.getByRole('button', { name: 'Confirm: fork from the beginning' }).click()
        const done = selected.locator('[data-forked]')
        await expect(done).toContainText('Forked')
        const newId = await done.getAttribute('data-forked')
        if (newId === null) throw new Error('the fork notice carries no new workflow id')
        await expect(section(page, 'forks').locator(`[data-related-row="${newId}"]`)).toHaveCount(1)
        await expect(section(page, 'forks')).not.toContainText('No workflow has been forked')
      })

      test('shows the parent of a child of the fan-out and selects it from the link', async ({
        page,
      }) => {
        await signIn(page)
        const fan = await fanOutOf(application)
        const child = await withClient(adminFor(clone), async (c) => {
          const result = await c.query<{ id: string }>(
            'select workflow_uuid as id from dbos.workflow_status where parent_workflow_id = $1 order by created_at, workflow_uuid limit 1',
            [fan.id],
          )
          return result.rows[0]
        })
        if (child === undefined) throw new Error('the fan-out has no child')
        await openRelated(page, child.id)
        await section(page, 'parent').getByRole('link', { name: fan.id }).click()
        await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(fan.id)
      })
    })
  }
})

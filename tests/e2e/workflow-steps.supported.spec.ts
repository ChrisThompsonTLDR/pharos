import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { enterPhase, expectPhasesWithinBudget, installProbeNow } from './frame-probe.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wfs_${tag}`
const connectionName = `workflow-steps-${tag}`
const pane = '[data-pane="selected"]'
const timeline = `${pane} [data-timeline]`
const stepsTable = `${pane} table[aria-label="Steps"]`

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''
let startedAt = 0

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)
const idOf = (key: string) => `stp-${tag}-${key}`
const longSteps = 450
const errorText = `<b>step blew up ${tag}</b>`

type Step = {
  number: number
  name: string
  from: number
  to: number | null
  error?: string
  child?: string
}

type Seed = {
  key: string
  status: string
  queue?: string
  startOffset: number | null
  endOffset: number | null
  steps: Step[]
}

const seeds: Seed[] = [
  {
    key: 'ok',
    status: 'SUCCESS',
    startOffset: 5,
    endOffset: 900,
    steps: [
      { number: 0, name: 'validate', from: 10, to: 60 },
      { number: 1, name: 'charge', from: 100, to: 250 },
      { number: 2, name: 'ship', from: 300, to: 800 },
    ],
  },
  {
    key: 'failed',
    status: 'ERROR',
    startOffset: 5,
    endOffset: 400,
    steps: [
      { number: 0, name: 'validate', from: 10, to: 60 },
      { number: 1, name: 'charge', from: 100, to: 130, error: errorText },
      { number: 2, name: 'ship', from: 200, to: null },
    ],
  },
  {
    key: 'parent',
    status: 'SUCCESS',
    startOffset: 5,
    endOffset: 100,
    steps: [{ number: 0, name: 'start_child', from: 10, to: 20, child: idOf('ok') }],
  },
  {
    key: 'instant',
    status: 'SUCCESS',
    startOffset: 5,
    endOffset: 5_000,
    steps: [
      { number: 0, name: 'instant', from: 10, to: 10 },
      { number: 1, name: 'long', from: 100, to: 5_000 },
    ],
  },
  {
    key: 'corrupt',
    status: 'SUCCESS',
    startOffset: 5,
    endOffset: 900,
    steps: [{ number: 0, name: 'backwards', from: 500, to: 100 }],
  },
  {
    key: 'pending-long',
    status: 'PENDING',
    startOffset: 5,
    endOffset: null,
    steps: Array.from({ length: longSteps }, (_, i) => ({
      number: i,
      name: 'tick',
      from: 10 + i * 20,
      to: 25 + i * 20,
    })),
  },
]

const ageMs = 30_000

async function insertSeeds() {
  await withClient(adminFor(clone), async (c) => {
    for (const seed of seeds) {
      const createdAt = startedAt - ageMs
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name,
            executor_id, created_at, updated_at, started_at_epoch_ms, completed_at, serialization)
         values ($1, $2, $3, $4, 'steps-v1', 'steps-app', 'exec-steps', $5, $5, $6, $7, 'js_superjson')`,
        [
          idOf(seed.key),
          seed.status,
          `steps.${seed.key}`,
          seed.queue ?? null,
          createdAt,
          seed.startOffset === null ? null : createdAt + seed.startOffset,
          seed.endOffset === null ? null : createdAt + seed.endOffset,
        ],
      )
      for (const step of seed.steps) {
        await c.query(
          `insert into dbos.operation_outputs
             (workflow_uuid, function_id, function_name, started_at_epoch_ms, completed_at_epoch_ms,
              error, child_workflow_id)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            idOf(seed.key),
            step.number,
            step.name,
            createdAt + step.from,
            step.to === null ? null : createdAt + step.to,
            step.error ?? null,
            step.child ?? null,
          ],
        )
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

async function open(page: Page, workflowId: string) {
  await page.goto(`/workflows?workflow=${encodeURIComponent(workflowId)}`)
  await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(workflowId)
}

const bars = (page: Page, name: string) => page.locator(timeline).getByRole('img', { name })

type Real = { id: string; total: number; failed: number; first: number | null }

async function findReal(spec: {
  name: string
  application?: string
  status: string
  queue?: string
  forked?: boolean
}): Promise<Real> {
  let queueFilter = ''
  const params: (string | null)[] = [spec.name, spec.application ?? null, spec.status]
  const forkedFilter = spec.forked === true ? 'and w.forked_from is not null' : ''
  if (spec.queue === 'none') {
    queueFilter = 'and w.queue_name is null'
  } else if (spec.queue === 'any') {
    queueFilter = 'and w.queue_name is not null'
  } else if (spec.queue !== undefined) {
    queueFilter = 'and w.queue_name = $4'
    params.push(spec.queue)
  }
  const rows = await withClient(adminFor(clone), async (c) => {
    const result = await c.query<{
      id: string
      first: number | null
      total: string
      failed: string
    }>(
      `select w.workflow_uuid as id,
              (select min(o.function_id) from dbos.operation_outputs o where o.workflow_uuid = w.workflow_uuid) as first,
              (select count(*) from dbos.operation_outputs o where o.workflow_uuid = w.workflow_uuid) as total,
              (select count(*) from dbos.operation_outputs o where o.workflow_uuid = w.workflow_uuid and o.error is not null) as failed
         from dbos.workflow_status w
        where w.name = $1 and ($2::text is null or w.application_name = $2::text) and w.status = $3 ${queueFilter} ${forkedFilter}
        order by w.created_at desc
        limit 1`,
      params,
    )
    return result.rows
  })
  const found = rows[0]
  if (found === undefined) {
    throw new Error(
      `the fixture has no ${spec.name} workflow of ${spec.application} in ${spec.status} (queue ${spec.queue ?? 'any'})`,
    )
  }
  return {
    id: found.id,
    first: found.first,
    total: Number(found.total),
    failed: Number(found.failed),
  }
}

const languages = [
  ['Python', 'orders-py', 'py-orders'],
  ['TypeScript', 'billing-ts', 'ts-orders'],
] as const

async function startSleepingNow() {
  await withClient(adminFor(clone), (c) =>
    c.query(
      `update dbos.operation_outputs o
          set started_at_epoch_ms = $1::bigint, completed_at_epoch_ms = $1::bigint + 86400000
         from dbos.workflow_status w
        where o.workflow_uuid = w.workflow_uuid
          and w.name = 'sleeps_for_a_day' and w.status = 'PENDING'
          and o.completed_at_epoch_ms - o.started_at_epoch_ms > 3600000`,
      [Date.now() - 2_000],
    ),
  )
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

test.describe('the step timeline and the steps tab', () => {
  test.describe.configure({ mode: 'serial' })
  test.use({ viewport: { width: 1440, height: 900 } })

  test('opens on the timeline tab with one solid bar per completed step, its number, name and duration, and the legend', async ({
    page,
  }) => {
    await signIn(page)
    await open(page, idOf('ok'))
    await expect(page.getByRole('tab', { name: 'Timeline', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await expect(bars(page, 'Completed (solid)')).toHaveCount(3)
    for (const [number, name, duration] of [
      [0, 'validate', '50 ms'],
      [1, 'charge', '150 ms'],
      [2, 'ship', '500 ms'],
    ] as const) {
      const row = page.locator(`${timeline} [data-timeline-row="${number}"]`)
      await expect(row).toContainText(String(number))
      await expect(row).toContainText(name)
      await expect(row).toContainText(duration)
    }
    await expect(
      page.locator(timeline).getByRole('list', { name: 'Bar fill legend' }),
    ).toContainText('diagonal hatch')
    for (const pattern of ['solid', 'diagonal hatch', 'vertical hatch', 'dashed', 'dotted']) {
      await expect(
        page.locator(timeline).getByRole('list', { name: 'Bar fill legend' }),
      ).toContainText(pattern)
    }
  })

  for (const [label, application, ordersQueue] of languages) {
    test.describe(`the real ${label} workflows of the fixture`, () => {
      test('shows a completed workflow with one solid bar per stored step and no queue wait', async ({
        page,
      }) => {
        await signIn(page)
        const real = await findReal({
          name: 'process_order',
          application,
          status: 'SUCCESS',
          queue: 'none',
        })
        await open(page, real.id)
        await expect(bars(page, 'Completed (solid)')).toHaveCount(real.total)
        await expect(page.locator(`${timeline} [data-timeline-row="queue-wait"]`)).toHaveCount(0)
        const fill = await page
          .locator(`${timeline} [data-bar="completed"]`)
          .first()
          .evaluate((el) => {
            const css = getComputedStyle(el)
            return { image: css.backgroundImage, border: css.borderTopStyle }
          })
        expect(fill).toEqual({ image: 'none', border: 'solid' })
      })

      test('draws the wait in the queue before the steps of a completed workflow that was enqueued', async ({
        page,
      }) => {
        await signIn(page)
        const real = await findReal({
          name: 'process_order',
          application,
          status: 'SUCCESS',
          queue: ordersQueue,
        })
        await open(page, real.id)
        const wait = page.locator(`${timeline} [data-timeline-row="queue-wait"]`)
        await expect(wait.getByRole('img', { name: 'Waiting in queue (dashed)' })).toHaveCount(1)
        await expect(bars(page, 'Completed (solid)')).toHaveCount(real.total)
        const dashed = await wait
          .getByRole('img')
          .evaluate((el) => getComputedStyle(el).borderTopStyle)
        expect(dashed).toBe('dashed')
        const waitBox = await wait.getByRole('img').boundingBox()
        const firstBar = await page
          .locator(`${timeline} [data-bar="completed"]`)
          .first()
          .boundingBox()
        if (waitBox === null || firstBar === null) throw new Error('a bar has no box')
        expect(waitBox.x + waitBox.width).toBeLessThanOrEqual(firstBar.x + 2)
        for (const box of await page
          .locator(`${timeline} [data-bar="completed"]`)
          .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width))) {
          expect(box).toBeGreaterThanOrEqual(12)
        }
      })

      test('draws no queue wait for a forked workflow: its copied steps began before the fork was created', async ({
        page,
      }) => {
        await signIn(page)
        const real = await findReal({
          name: 'process_order',
          application,
          status: 'SUCCESS',
          forked: true,
        })
        await open(page, real.id)
        await expect(bars(page, 'Completed (solid)')).toHaveCount(real.total)
        await expect(page.locator(`${timeline} [data-timeline-row="queue-wait"]`)).toHaveCount(0)
      })

      test('shows a failed workflow: the failing step hatched, the others solid', async ({
        page,
      }) => {
        await signIn(page)
        const real = await findReal({ name: 'fails_at_step', application, status: 'ERROR' })
        expect(real.failed).toBeGreaterThanOrEqual(1)
        await open(page, real.id)
        await expect(bars(page, 'Failed (diagonal hatch)')).toHaveCount(real.failed)
        await expect(bars(page, 'Completed (solid)')).toHaveCount(real.total - real.failed)
        const image = await page
          .locator(`${timeline} [data-bar="failed"]`)
          .first()
          .evaluate((el) => getComputedStyle(el).backgroundImage)
        expect(image).toContain('45deg')
      })

      test('shows a sleeping workflow with a running step measured to now, not to its wake time', async ({
        page,
      }) => {
        await signIn(page)
        await startSleepingNow()
        const real = await findReal({ name: 'sleeps_for_a_day', application, status: 'PENDING' })
        await open(page, real.id)
        await expect(bars(page, 'Running (vertical hatch)')).toHaveCount(1)
        await expect(bars(page, 'Completed (solid)')).toHaveCount(0)
        await expect(page.locator(`${timeline} [data-timeline-row="in-progress"]`)).toHaveCount(0)
        const duration = await page
          .locator(`${timeline} [data-bar-kind="running"]`)
          .first()
          .locator('span.font-mono')
          .last()
          .textContent()
        expect(duration ?? '').toMatch(/^(\d+(\.\d)? (ms|s)|\d+m \d+s) so far$/)
        const image = await page
          .locator(`${timeline} [data-bar="running"]`)
          .first()
          .evaluate((el) => getComputedStyle(el).backgroundImage)
        expect(image).toContain('90deg')
      })

      test('draws the step in progress of a workflow that waits for a message, which is stored only when it finishes', async ({
        page,
      }) => {
        await signIn(page)
        const real = await findReal({ name: 'waits_for_message', application, status: 'PENDING' })
        await open(page, real.id)
        const progress = page.locator(`${timeline} [data-timeline-row="in-progress"]`)
        await expect(progress).toContainText('In progress')
        await expect(progress).toContainText('so far')
        await expect(progress.getByRole('img', { name: 'Running (vertical hatch)' })).toHaveCount(1)
        await expect(bars(page, 'Completed (solid)')).toHaveCount(real.total)
      })

      test('shows a canceled sleeping workflow as cancelled and ends the step at the cancellation', async ({
        page,
      }) => {
        await signIn(page)
        const real = await findReal({ name: 'sleeps_for_a_day', application, status: 'CANCELLED' })
        await open(page, real.id)
        await expect(bars(page, 'Cancelled (dotted)')).toHaveCount(real.total)
        await expect(bars(page, 'Completed (solid)')).toHaveCount(0)
        await expect(page.locator(`${timeline} [data-timeline-row="queue-wait"]`)).toHaveCount(0)
        const dotted = await bars(page, 'Cancelled (dotted)')
          .first()
          .evaluate((el) => getComputedStyle(el).borderTopStyle)
        expect(dotted).toBe('dotted')
        const duration = await page
          .locator(`${timeline} [data-bar-kind="cancelled"]`)
          .first()
          .locator('span.font-mono')
          .last()
          .textContent()
        expect(duration ?? '').toMatch(/^\d+(\.\d)? (ms|s)$/)
      })

      test('shows an enqueued workflow as waiting in a queue, still growing, with no steps and no numbering note', async ({
        page,
      }) => {
        await signIn(page)
        const real = await findReal({
          name: 'process_order',
          status: 'ENQUEUED',
          queue: 'unserved',
        })
        await open(page, real.id)
        await expect(bars(page, 'Waiting in queue (dashed)')).toHaveCount(1)
        await expect(page.locator(`${timeline} [data-timeline-row="queue-wait"]`)).toContainText(
          'so far',
        )
        await expect(page.locator(pane)).toContainText('This workflow has no steps.')
        await expect(page.locator('[data-step-numbering]')).toHaveCount(0)
      })

      test('shows a delayed workflow as waiting in a queue', async ({ page }) => {
        await signIn(page)
        const real = await findReal({
          name: 'process_order',
          status: 'DELAYED',
          queue: ordersQueue,
        })
        await open(page, real.id)
        await expect(bars(page, 'Waiting in queue (dashed)')).toHaveCount(1)
        await expect(page.locator(`${timeline} [data-timeline-row="queue-wait"]`)).toContainText(
          'so far',
        )
      })

      test('draws no queue wait for a workflow that was recovered after a crash, whose first run was not waiting', async ({
        page,
      }) => {
        await signIn(page)
        const real = await findReal({
          name: 'crashes_the_process',
          application,
          status: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
        })
        await open(page, real.id)
        await expect(bars(page, 'Completed (solid)')).toHaveCount(real.total)
        await expect(page.locator(`${timeline} [data-timeline-row="queue-wait"]`)).toHaveCount(0)
        await expect(bars(page, 'Waiting in queue (dashed)')).toHaveCount(0)
      })
    })
  }

  test('draws a step of an old database that stored no completion time as failed in a failed workflow', async ({
    page,
  }) => {
    await signIn(page)
    await open(page, idOf('failed'))
    await expect(bars(page, 'Completed (solid)')).toHaveCount(1)
    await expect(bars(page, 'Failed (diagonal hatch)')).toHaveCount(2)
    await expect(page.locator(`${timeline} [data-timeline-row="2"]`)).toContainText('not recorded')
    await expect(page.locator(pane)).not.toContainText(errorText)
    await expect(page.locator(pane)).not.toContainText('step blew up')
  })

  test('lists the same steps in the steps tab with number, name, state and duration, and the child under the name', async ({
    page,
  }) => {
    await signIn(page)
    await open(page, idOf('failed'))
    await page.getByRole('tab', { name: 'Steps', exact: true }).click()
    const table = page.locator(stepsTable)
    await expect(table.getByRole('columnheader')).toHaveText(['Step', 'Name', 'State', 'Duration'])
    await expect(table.locator('tbody tr')).toHaveCount(3)
    const second = table.locator('[data-step-row="1"]')
    await expect(second.getByRole('cell')).toHaveText(['1', 'charge', 'Failed', '30 ms'])
    const third = table.locator('[data-step-row="2"]')
    await expect(third.getByRole('cell').nth(2)).toHaveText('Failed')
    await expect(third.getByRole('cell').nth(3)).toHaveText('not recorded')
    await expect(table.locator('[data-step-row="0"]').getByRole('cell').nth(2)).toHaveText(
      'Completed',
    )
  })

  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    test(`at ${width} by ${height} px shows the timeline and its first step without scrolling, the Duration column without sideways scrolling, and the tabs on one row`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height })
      await signIn(page)
      await open(page, idOf('ok'))
      await expect(page.locator(`${timeline} [data-timeline-row="0"]`)).toBeInViewport({
        ratio: 1,
      })
      const tabTops = await page
        .locator(`${pane} [role="tab"]`)
        .evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().top)))
      expect(tabTops).toHaveLength(5)
      expect(new Set(tabTops).size).toBe(1)

      await page.getByRole('tab', { name: 'Steps', exact: true }).click()
      const table = page.locator(stepsTable)
      const duration = await table.getByRole('columnheader', { name: 'Duration' }).boundingBox()
      const paneBox = await page.locator(pane).boundingBox()
      if (duration === null || paneBox === null) throw new Error('the pane has no box')
      expect(duration.x + duration.width).toBeLessThanOrEqual(paneBox.x + paneBox.width)
      expect(
        await table.evaluate((node) => node.scrollWidth - node.clientWidth),
      ).toBeLessThanOrEqual(0)
    })
  }

  test('links the child workflow of a step and opens it', async ({ page }) => {
    await signIn(page)
    await open(page, idOf('parent'))
    await page.getByRole('tab', { name: 'Steps', exact: true }).click()
    await page
      .locator(stepsTable)
      .getByRole('link', { name: idOf('ok') })
      .click()
    await expect(page).toHaveURL(new RegExp(`workflow=${idOf('ok')}`))
    await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(idOf('ok'))
  })

  test('shows step numbers as stored, with a note derived from the lowest stored number, for a Python and a TypeScript workflow', async ({
    page,
  }) => {
    await signIn(page)
    const python = await findReal({
      name: 'process_order',
      application: 'orders-py',
      status: 'SUCCESS',
      queue: 'none',
    })
    const typescript = await findReal({
      name: 'process_order',
      application: 'billing-ts',
      status: 'SUCCESS',
      queue: 'none',
    })
    expect(python.first).toBe(1)
    expect(typescript.first).toBe(0)

    for (const [real, from] of [
      [python, 1],
      [typescript, 0],
    ] as const) {
      await open(page, real.id)
      const note = page.locator('[data-step-numbering]')
      await expect(note).toContainText(`This workflow numbers its steps from ${from}.`)
      await expect(note).toHaveAttribute('data-step-numbering', String(from))
      await expect(page.locator(`${timeline} [data-timeline-row="${from}"]`)).toBeVisible()
      await expect(page.locator(`${timeline} [data-timeline-row="0"]`)).toHaveCount(
        from === 0 ? 1 : 0,
      )
      await page.getByRole('tab', { name: 'Steps', exact: true }).click()
      await expect(
        page.locator(stepsTable).locator('tbody tr').first().getByRole('cell').first(),
      ).toHaveText(String(from))
      await expect(page.locator('[data-step-numbering]')).toContainText(
        `numbers its steps from ${from}`,
      )
    }
  })

  test('shows no numbering note for a workflow without steps', async ({ page }) => {
    await signIn(page)
    const unserved = await findReal({
      name: 'process_order',
      status: 'ENQUEUED',
      queue: 'unserved',
    })
    await open(page, unserved.id)
    await page.getByRole('tab', { name: 'Steps', exact: true }).click()
    await expect(page.locator(pane)).toContainText('This workflow has no steps.')
    await expect(page.locator('[data-step-numbering]')).toHaveCount(0)
    await expect(page.locator(pane)).not.toContainText('numbers its steps')
  })

  for (const [label, application] of languages) {
    test(`pages the 5,000-step ${label} workflow 200 at a time and stays responsive while loading more`, async ({
      page,
    }) => {
      await signIn(page)
      const long = await findReal({
        name: 'long_running_steps',
        application,
        status: 'SUCCESS',
      })
      expect(long.total).toBeGreaterThanOrEqual(5_000)
      await open(page, long.id)

      const shown = page.locator('[data-steps-shown]')
      await expect(shown).toHaveAttribute('data-steps-shown', '200')
      await expect(shown).toHaveAttribute('data-steps-total', String(long.total))
      await expect(shown).toContainText(
        `Showing 200 of ${long.total.toLocaleString('en-US')} steps`,
      )
      await expect(page.locator(`${timeline} [data-timeline-row]`)).toHaveCount(200)
      await expect(
        page.locator(timeline).getByRole('img', { name: 'Completed (solid)' }),
      ).toHaveCount(200)

      await installProbeNow(page, { phase: 'idle', rowSelector: null })
      const phase = (name: string) => enterPhase(page, name)
      await phase('timeline 200 to 400')
      await page.getByRole('button', { name: 'Load more steps' }).click()
      await expect(shown).toHaveAttribute('data-steps-shown', '400')
      await expect(page.locator(`${timeline} [data-timeline-row]`)).toHaveCount(400)

      await phase('steps table mount of 400 rows')
      await page.getByRole('tab', { name: 'Steps', exact: true }).click()
      await expect(page.locator(stepsTable).locator('tbody tr')).toHaveCount(400)

      await phase('steps table 400 to 600')
      await page.getByRole('button', { name: 'Load more steps' }).click()
      await expect(shown).toHaveAttribute('data-steps-shown', '600')
      await phase('idle')

      await expectPhasesWithinBudget(page, 250)
    })
  }

  test('refreshes a running workflow in the background', async ({ page }) => {
    const seen: { background: boolean }[] = []
    await page.route('**/api/workflow-steps?*', async (route) => {
      seen.push({ background: route.request().headers()['x-background-poll'] === '1' })
      await route.continue()
    })
    await signIn(page)
    await startSleepingNow()
    const running = await findReal({
      name: 'sleeps_for_a_day',
      application: 'orders-py',
      status: 'PENDING',
    })
    await open(page, running.id)
    await expect(bars(page, 'Running (vertical hatch)')).toHaveCount(1)
    await expect.poll(() => seen.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2)
    expect(seen[0]?.background).toBe(false)
    expect(seen[1]?.background).toBe(true)
    await expect(page.locator(`${pane} [data-action="cancel"]`)).toHaveCount(1)
    await expect(page.locator(`${pane} [data-slot="actions"]`)).toHaveCount(1)
  })

  test('refreshes only the last loaded page of a running workflow, and a retry reads every page as a foreground read', async ({
    page,
  }) => {
    const seen: { after: string | null; background: boolean; total: boolean }[] = []
    let failing = false
    await page.route('**/api/workflow-steps?*', async (route) => {
      if (failing) {
        await route.abort('failed')
        return
      }
      const url = new URL(route.request().url())
      seen.push({
        after: url.searchParams.get('after'),
        background: route.request().headers()['x-background-poll'] === '1',
        total: url.searchParams.get('total') === '1',
      })
      await route.continue()
    })
    await signIn(page)
    await open(page, idOf('pending-long'))
    const shown = page.locator('[data-steps-shown]')
    await expect(shown).toHaveAttribute('data-steps-shown', '200')
    await page.getByRole('button', { name: 'Load more steps' }).click()
    await expect(shown).toHaveAttribute('data-steps-shown', '400')
    await page.getByRole('button', { name: 'Load more steps' }).click()
    await expect(shown).toHaveAttribute('data-steps-shown', String(longSteps))

    const before = seen.length
    await expect.poll(() => seen.length - before, { timeout: 30_000 }).toBeGreaterThanOrEqual(2)
    const polls = seen.slice(before)
    expect(polls.every((p) => p.after === '399' && p.background && p.total)).toBe(true)

    failing = true
    const stale = page.locator(`${pane} [data-state="stale"]`)
    await expect(stale).toContainText('The refresh failed.', { timeout: 30_000 })
    failing = false
    const beforeRetry = seen.length
    await stale.getByRole('button', { name: 'Try again' }).click()
    await expect(stale).toHaveCount(0)
    const retried = seen.slice(beforeRetry).filter((r) => !r.background)
    expect(new Set(retried.map((r) => r.after))).toEqual(new Set([null, '199', '399']))
    expect(seen.slice(beforeRetry).filter((r) => r.after === null && r.background)).toHaveLength(0)
    expect(seen.slice(beforeRetry).filter((r) => r.after === '199' && r.background)).toHaveLength(0)
  })

  test('moves between the timeline, steps, input / output and related tabs with the arrow keys, and keeps one tab in the tab order', async ({
    page,
  }) => {
    await signIn(page)
    await open(page, idOf('ok'))
    const timelineTab = page.getByRole('tab', { name: 'Timeline', exact: true })
    const stepsTab = page.getByRole('tab', { name: 'Steps', exact: true })
    const payloadTab = page.getByRole('tab', { name: 'Input / Output', exact: true })
    const eventsTab = page.getByRole('tab', { name: 'Events and streams', exact: true })
    const relatedTab = page.getByRole('tab', { name: 'Related', exact: true })
    const tabs = page.locator(`${pane} [role="tab"]`)
    await expect(timelineTab).toHaveAttribute('tabindex', '0')
    await expect(stepsTab).toHaveAttribute('tabindex', '-1')
    await expect(payloadTab).toHaveAttribute('tabindex', '-1')
    await expect(tabs.and(page.locator('[tabindex="0"]'))).toHaveCount(1)
    await expect(eventsTab).toBeEnabled()
    await expect(eventsTab).toHaveAttribute('tabindex', '-1')
    await expect(relatedTab).toBeEnabled()
    await expect(relatedTab).toHaveAttribute('tabindex', '-1')
    await timelineTab.focus()
    await page.keyboard.press('ArrowRight')
    await expect(stepsTab).toBeFocused()
    await expect(stepsTab).toHaveAttribute('aria-selected', 'true')
    await expect(stepsTab).toHaveAttribute('tabindex', '0')
    await expect(timelineTab).toHaveAttribute('tabindex', '-1')
    await expect(page.locator(stepsTable)).toBeVisible()
    await page.keyboard.press('ArrowRight')
    await expect(payloadTab).toBeFocused()
    await expect(payloadTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.locator(`${pane} [data-slot="payloads"]`)).toBeVisible()
    await expect(tabs.and(page.locator('[tabindex="0"]'))).toHaveCount(1)
    await page.keyboard.press('ArrowRight')
    await expect(eventsTab).toBeFocused()
    await expect(eventsTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.locator(`${pane} [data-slot="communication"]`)).toBeVisible()
    await page.keyboard.press('ArrowRight')
    await expect(relatedTab).toBeFocused()
    await expect(relatedTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.locator(`${pane} [data-related-panel]`)).toBeVisible()
    await page.keyboard.press('ArrowRight')
    await expect(timelineTab).toBeFocused()
    await expect(page.locator(timeline)).toBeVisible()
    await page.keyboard.press('ArrowLeft')
    await expect(relatedTab).toBeFocused()
    await page.keyboard.press('Home')
    await expect(timelineTab).toBeFocused()
    await page.keyboard.press('End')
    await expect(relatedTab).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(eventsTab).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(payloadTab).toBeFocused()
  })

  test('draws a step that took no time as a bar you can see', async ({ page }) => {
    await signIn(page)
    await open(page, idOf('instant'))
    const box = await page.locator(`${timeline} [data-bar="completed"]`).first().boundingBox()
    if (box === null) throw new Error('the bar has no box')
    expect(box.width).toBeGreaterThanOrEqual(2)
  })

  test('says so when the steps cannot be read, and does not draw a partial timeline', async ({
    page,
  }) => {
    await page.route('**/api/workflow-steps?*', (route) => route.abort('failed'))
    await signIn(page)
    await open(page, idOf('ok'))
    await expect(page.locator(pane).getByRole('alert')).toContainText(
      'The app server could not be reached',
    )
    await expect(page.locator(timeline)).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
  })

  test('says the stored step times are invalid, not that the database is unreachable', async ({
    page,
  }) => {
    await signIn(page)
    await open(page, idOf('corrupt'))
    const alert = page.locator(pane).getByRole('alert')
    await expect(alert).toContainText('Stored step times are invalid')
    await expect(alert).not.toContainText('could not be read')
    await expect(page.locator(timeline)).toHaveCount(0)
  })
})

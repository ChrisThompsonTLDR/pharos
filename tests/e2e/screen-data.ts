import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import type { Screen } from './screens.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()

const statuses = [
  'SUCCESS',
  'ERROR',
  'PENDING',
  'ENQUEUED',
  'DELAYED',
  'CANCELLED',
  'SUSPENDED',
  'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
] as const

export type ScreenData = {
  tag: string
  /** One workflow with steps, an event and a related child, opened on the detail tabs. */
  selectedWorkflow: string
  /** The id of the seeded workflow with this status. */
  workflowWith: (status: (typeof statuses)[number]) => string
  fixture: FixtureHandle
  connectionName: string
  /** The superuser on the copy, for rows that one spec adds. */
  adminDatabaseUrl: string
  admin: Signed
  cleanUp: () => Promise<void>
}

/**
 * Copies the fixture's frozen database, adds one workflow per status, steps, an event and a
 * schedule, saves a connection to the copy and makes it active. Call it from beforeAll.
 */
export async function prepareScreenData(prefix: string): Promise<ScreenData> {
  const tag = randomBytes(4).toString('hex')
  const clone = `${prefix}_${tag}`
  const id = test.info().project.name.replace(/^ui-supported-/, '')
  const fixture: FixtureHandle | undefined = stack.fixtures.find((f) => f.id === id)
  if (fixture === undefined) throw new Error(`the stack has no fixture ${id}`)
  const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)
  await withClient(stack.adminUrl, (c) =>
    c.query(`create database "${clone}" template "${fixture.frozenDatabase}"`),
  )
  const now = Date.now()
  const workflowId = (status: (typeof statuses)[number]) => `screen-${tag}-${status.toLowerCase()}`
  const selectedWorkflow = workflowId('SUCCESS')
  await withClient(adminFor(clone), async (c) => {
    for (const [index, status] of statuses.entries()) {
      const createdAt = now - 120_000 + index * 1_000
      const finished = status === 'SUCCESS' || status === 'ERROR'
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, queue_name, application_version, application_name,
            executor_id, created_at, updated_at, started_at_epoch_ms, completed_at)
         values ($1, $2, $3, $4, 'screens-v1', 'screens-app', 'exec-screens', $5, $5, $6, $7)`,
        [
          workflowId(status),
          status,
          `screens.${tag}`,
          status === 'ENQUEUED' ? 'screens-queue' : null,
          createdAt,
          status === 'ENQUEUED' ? null : createdAt + 5,
          finished ? createdAt + 900 : null,
        ],
      )
    }
    for (let step = 1; step <= 4; step++) {
      await c.query(
        `insert into dbos.operation_outputs
           (workflow_uuid, function_id, function_name, started_at_epoch_ms, completed_at_epoch_ms, error)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          selectedWorkflow,
          step,
          `step_${step}`,
          now - 119_000 + step * 100,
          now - 119_000 + step * 100 + 40,
          step === 3 ? 'boom' : null,
        ],
      )
    }
    await c.query(
      `insert into dbos.workflow_events (workflow_uuid, key, value, serialization)
       values ($1, 'progress', $2, 'portable_json')`,
      [selectedWorkflow, JSON.stringify({ done: 3 })],
    )
    await c.query(
      `insert into dbos.workflow_schedules (schedule_id, schedule_name, workflow_name, schedule, status, context)
       values ($1, $1, 'nightly_report', '*/5 * * * *', 'ACTIVE', '{}')`,
      [`screens-${tag}`],
    )
  })
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  const admin: Signed = await signInApi(uiBase, stack.uiAdmin)
  const saved = await api(admin, 'POST', '/api/connections', {
    name: `screens-${tag}`,
    readUrl: urlWithDatabase(fixture.frozenReadOnlyUrl, clone),
    writeUrl: urlWithDatabase(fixture.frozenWriteUrl, clone),
  })
  if (saved.status !== 201) throw new Error(`the connection was not saved: ${saved.text}`)
  const connectionId = String(saved.json.id)
  const active = await api(admin, 'PUT', '/api/active-connection', { id: connectionId })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
  return {
    tag,
    selectedWorkflow,
    workflowWith: workflowId,
    fixture,
    connectionName: `screens-${tag}`,
    adminDatabaseUrl: adminFor(clone),
    admin,
    cleanUp: async () => {
      await api(admin, 'DELETE', `/api/connections/${connectionId}`)
      await withClient(stack.adminUrl, (c) =>
        c.query(`drop database if exists "${clone}" with (force)`),
      )
    },
  }
}

export async function signIn(page: Page): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

/** Opens a screen with its data loaded, and the detail tab when it names one. */
export async function openScreen(page: Page, screen: Screen, data: ScreenData): Promise<void> {
  const search = screen.detailTab === undefined ? '' : `?workflow=${data.selectedWorkflow}`
  await page.goto(`${screen.route}${search}`)
  // On a phone a selected workflow replaces the list, so the list's h1 is hidden by design and the
  // detail pane's h2 names the screen.
  const heading =
    screen.detailTab === undefined
      ? page.locator('h1').first()
      : page.locator('aside[aria-label="Workflow detail"] h2').first()
  await expect(heading).toBeVisible()
  if (screen.rows !== undefined) await expect(page.locator(screen.rows).first()).toBeVisible()
  if (screen.detailTab !== undefined) {
    const tab = page.getByRole('tab', { name: screen.detailTab })
    await expect(tab).toBeVisible()
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
  }
  await page.waitForLoadState('networkidle')
}

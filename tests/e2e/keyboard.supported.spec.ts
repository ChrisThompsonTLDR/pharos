import { expect, type Locator, type Page, test } from '@playwright/test'
import { dialogs, firstActionSchema } from './dialogs.ts'
import { type ExpectedStops, expectTabOrder, tabBackTo, tabCycle, tabTo } from './keyboard.ts'
import { prepareScreenData, type ScreenData, signIn } from './screen-data.ts'
import { api, loadStack, withClient } from './support.ts'

/*
 * After the sign-in, every flow uses page.keyboard. Locators only find an element, wait for a
 * result or read state. scripts/docs.test.ts fails when docs/accessibility.md lists a key that no
 * press below uses.
 */

const stack = loadStack()
const extraWorkflows = 60
let data: ScreenData
let queueName = ''
let scheduleName = ''
let bulkName = ''

test.use({ viewport: { width: 1440, height: 900 } })

const hasActions = () => data.fixture.schemaVersion >= firstActionSchema

test.beforeAll(async () => {
  data = await prepareScreenData('kb')
  queueName = `kb-${data.tag}`
  scheduleName = `kb-schedule-${data.tag}`
  bulkName = `kbbulk.${data.tag}`
  await withClient(data.adminDatabaseUrl, async (client) => {
    await client.query(
      `insert into dbos.workflow_status
         (workflow_uuid, status, name, created_at, updated_at, started_at_epoch_ms, completed_at)
       select 'kb-bulk-' || $1 || '-' || n, 'SUCCESS', $2, $3::bigint - n, $3, $3, $3
         from generate_series(1, $4::int) n`,
      [data.tag, bulkName, Date.now() - 600_000, extraWorkflows],
    )
    await client.query(
      `insert into dbos.workflow_status
         (workflow_uuid, status, name, created_at, updated_at, application_name, serialization)
       values ($1, 'SUCCESS', 'nightly_report', $2, $2, $3, 'js_superjson')`,
      [`kb-nightly-${data.tag}`, Date.now() - 600_000, data.fixture.typescriptApp.name],
    )
    await client.query(
      `insert into dbos.workflow_schedules
         (schedule_id, schedule_name, workflow_name, workflow_class_name, schedule, status, context,
          application_name, cron_timezone)
       values ($1, $1, 'nightly_report', '', '0 3 * * *', 'ACTIVE', $2, $3, 'UTC')`,
      [
        scheduleName,
        '{"json":{"audience":"ops"},"__dbos_serializer":"superjson"}',
        data.fixture.typescriptApp.name,
      ],
    )
  })
  if (hasActions()) {
    const reply = await api(data.admin, 'POST', '/api/queue-actions/register', {
      name: queueName,
      expectedCount: 1,
    })
    if (reply.status !== 200) throw new Error(`the queue was not registered: ${reply.text}`)
  }
})

test.afterAll(async () => {
  await data.cleanUp()
})

async function open(page: Page, path: string, ready: Locator) {
  await page.goto(path)
  await expect(ready.first()).toBeVisible()
  await page.waitForLoadState('networkidle')
}

const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true })
const cardsOf = (page: Page) => page.locator('[data-workflow-id]')
const paneOf = (page: Page) => page.locator('aside[aria-label="Workflow detail"]')

const header = ['Connection', 'Manage connections']
const headerEnd = ['Change password', 'Sign out']
const sections = ['Overview', 'Workflows', 'Queues', 'Schedules', 'Executors', 'Audit log', 'Users']
const shell = [...header, ...headerEnd, ...sections]

async function expectScreenOrder(page: Page, expected: ExpectedStops) {
  expectTabOrder(await tabCycle(page), expected)
}

test.describe('keyboard only', () => {
  test('Login: refuse a wrong password and sign in', async ({ page }) => {
    const submit = page.getByRole('button', { name: 'Sign in' })
    await open(page, '/login', submit)
    await expect(submit).toBeEnabled()
    await expectScreenOrder(page, ['Username', 'Password', 'Sign in'])
    await open(page, '/login', submit)
    await expect(submit).toBeEnabled()
    await tabTo(page, page.getByLabel('Username'))
    await page.keyboard.type('nobody')
    await page.keyboard.press('Tab')
    await page.keyboard.type('wrong-password-for-nobody')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(submit).toBeFocused()

    await tabBackTo(page, page.getByLabel('Username'))
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.type(stack.uiAdmin.username)
    await page.keyboard.press('Tab')
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.type(stack.uiAdmin.password)
    await page.keyboard.press('Enter')
    await expect(heading(page, 'Overview')).toBeVisible()
  })

  test('Overview: read the panels and move between the sections', async ({ page }) => {
    await signIn(page)
    await open(page, '/', page.locator('[data-scroll-box]'))
    await expectScreenOrder(page, [
      ...header,
      'Time range',
      ...headerEnd,
      ...sections,
      /^Workflows by (status|queue)$/,
      /^Show as table$/,
      /^Time from creation to start, by queue$/,
      /^\S+$/,
      /^Duration of finished workflows, by name$/,
    ])
    const paths: Record<string, string> = {
      Workflows: '/workflows',
      Queues: '/queues',
      Schedules: '/schedules',
      Executors: '/executors',
      'Audit log': '/audit-log',
      Users: '/users',
      Overview: '/',
    }
    for (const [name, path] of Object.entries(paths)) {
      const nav = page.getByRole('navigation', { name: 'Sections' })
      await tabTo(page, nav.getByRole('link', { name, exact: true }))
      await page.keyboard.press('Enter')
      await expect.poll(() => new URL(page.url()).pathname).toBe(path)
      await expect(heading(page, name)).toBeVisible()
    }
  })

  test('Workflows: the Tab order, the filter rail, the search and the pages', async ({ page }) => {
    await signIn(page)
    await open(page, '/workflows', cardsOf(page))
    await expect(page.locator('[data-facet-value]').first()).toBeVisible()
    await expectScreenOrder(page, [
      ...header,
      'Application',
      'Time range',
      ...headerEnd,
      ...sections,
      /, [\d,]+\+? workflows?$|^Show more$/,
      /^(Enqueue|Send message)$/,
      'Search workflows',
      'Search',
      'Search match',
      'Sort by',
      /^Select all \d+ loaded$/,
      /^(Select workflow|Open) /,
      'Load more',
    ])

    await open(page, '/workflows', cardsOf(page))
    const pending = page.locator('[data-facet-value="PENDING"] input')
    await tabTo(page, pending)
    await page.keyboard.press('Space')
    await expect(page.locator('[data-action="clear-filters"]')).toBeVisible()
    await expect
      .poll(() => cardsOf(page).locator('[data-status]:not([data-status="PENDING"])').count())
      .toBe(0)
    await expect(pending).toBeFocused()
    await tabTo(page, page.locator('[data-action="clear-filters"]'))
    await page.keyboard.press('Enter')
    await expect(heading(page, 'Workflows')).toBeFocused()
    await expect(pending).not.toBeChecked()

    const search = page.getByLabel('Search workflows')
    await tabTo(page, search)
    await page.keyboard.type(bulkName)
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-total]')).toHaveAttribute('data-total', String(extraWorkflows))
    await expect(search).toBeFocused()

    const loaded = await cardsOf(page).count()
    expect(loaded).toBeLessThan(extraWorkflows)
    await tabTo(page, page.getByRole('button', { name: 'Load more' }))
    await page.keyboard.press('Enter')
    await expect(cardsOf(page)).toHaveCount(extraWorkflows)
    await expect(cardsOf(page).nth(loaded)).toBeFocused()
  })

  test('Workflows: set a custom time range', async ({ page }) => {
    await signIn(page)
    const now = Date.now()
    await open(
      page,
      `/workflows?range=custom&from=${now - 3_600_000}&to=${now + 3_600_000}`,
      cardsOf(page),
    )
    const start = page.getByLabel('Range start')
    const before = await start.inputValue()
    await tabTo(page, start)
    for (let press = 0; press < 2; press++) {
      const url = page.url()
      await page.keyboard.press('ArrowDown')
      await expect.poll(() => page.url()).not.toBe(url)
      await expect(start).toBeFocused()
    }
    expect(await start.inputValue()).not.toBe(before)
  })

  test('Workflows: open a workflow, switch its tabs, cancel it and close it', async ({ page }) => {
    await signIn(page)
    await open(page, `/workflows?search=screens.${data.tag}`, cardsOf(page))
    const id = data.workflowWith('PENDING')
    const card = page.locator(`[data-workflow-id="${id}"]`)
    await tabTo(page, card)
    await page.keyboard.press('Enter')
    const pane = paneOf(page)
    await expect(pane.locator('[data-selected-id]')).toBeFocused()

    const tab = (name: string) => pane.getByRole('tab', { name })
    await tabTo(page, tab('Timeline'))
    const expectOpen = async (name: string) => {
      await expect(tab(name)).toHaveAttribute('aria-selected', 'true')
      await expect(tab(name)).toBeFocused()
    }
    await page.keyboard.press('ArrowRight')
    await expectOpen('Steps')
    await page.keyboard.press('End')
    await expectOpen('Related')
    await page.keyboard.press('ArrowLeft')
    await expectOpen('Events and streams')
    await page.keyboard.press('Home')
    await expectOpen('Timeline')

    if (hasActions()) {
      const cancel = pane.locator('[data-action="cancel"]')
      await tabBackTo(page, cancel)
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(cancel).toBeFocused()

      await page.keyboard.press('Space')
      const confirm = dialog.locator('[data-confirm-action="cancel"]')
      await expect(confirm).toBeEnabled()
      await tabTo(page, confirm)
      await page.keyboard.press('Enter')
      await expect(pane.locator('[data-action-done]')).toContainText('Canceled 1 workflow')
      await expect(pane.locator('div:has(> [data-action-done])')).toBeFocused()
    }

    const close = pane.getByRole('button', { name: 'Close and clear the selection' })
    await tabBackTo(page, close)
    await page.keyboard.press('Enter')
    await expect(pane).toHaveAttribute('data-pane', 'empty')
    await expect(card).toBeFocused()
  })

  test('Workflows: select rows and delete them with a typed count', async ({ page }) => {
    await signIn(page)
    await open(page, `/workflows?search=${bulkName}`, cardsOf(page))
    test.skip(!hasActions(), 'bulk actions need a newer DBOS schema')
    const total = Number(await page.locator('[data-total]').getAttribute('data-total'))
    const row = page.locator('[data-select-workflow]').first()
    await tabTo(page, row)
    await page.keyboard.press('Space')
    await expect(row).toBeChecked()
    await expect(page.locator('[data-selection-summary]')).toHaveText('1 workflow selected')

    const all = page.locator('[data-select-loaded]')
    await tabBackTo(page, all)
    await page.keyboard.press('Space')
    await expect(all).toBeChecked()
    await tabTo(page, page.locator('[data-bulk-action="delete"]'))
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('alertdialog')
    const confirm = dialog.locator('[data-confirm-action="bulk-delete"]')
    const typed = dialog.locator('[data-typed-count]')
    await expect(typed).toBeVisible()
    await expect(confirm).toBeDisabled()
    const count = await dialog
      .locator('[data-bulk-applicable]')
      .getAttribute('data-bulk-applicable')
    await tabTo(page, typed)
    await page.keyboard.type(String(count))
    await expect(confirm).toBeEnabled()
    await tabTo(page, confirm)
    await page.keyboard.press('Enter')
    const dismiss = page.locator('[data-run-dismiss]')
    await expect(dismiss).toBeVisible()
    await tabTo(page, dismiss)
    await page.keyboard.press('Enter')
    await expect(heading(page, 'Workflows')).toBeFocused()
    await expect(page.locator('[data-total]')).toHaveAttribute(
      'data-total',
      String(total - Number(count)),
    )
  })

  test('Queues: register a queue and delete it', async ({ page }) => {
    await signIn(page)
    const rows = page.locator('[data-queue-name]')
    await open(page, '/queues', rows)
    await expectScreenOrder(page, [
      ...shell,
      /^Register queue$/,
      /^(Enqueue onto|Delete queue) /,
      /^Queues$/,
    ])
    test.skip(!hasActions(), 'queue actions need a newer DBOS schema')
    await open(page, '/queues', rows)
    await tabTo(page, page.locator('[data-queue-register]'))
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toBeVisible()
    const name = `kb-new-${data.tag}`
    await page.keyboard.press('Tab')
    await page.keyboard.type(name)
    const register = dialog.locator('[data-confirm-action="register-queue"]')
    await expect(register).toBeEnabled()
    await tabTo(page, register)
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-done-region]')).toBeFocused()
    await expect(page.locator(`[data-queue-name="${name}"]`)).toBeVisible()

    await tabTo(page, page.locator(`[data-queue-delete="${name}"]`))
    await page.keyboard.press('Enter')
    const confirm = dialog.locator('[data-confirm-action="delete-queue"]')
    await expect(confirm).toBeEnabled()
    await tabTo(page, confirm)
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-done-region]')).toBeFocused()
    await expect(page.locator(`[data-queue-name="${name}"]`)).toBeHidden()
  })

  test('Schedules: pause a schedule', async ({ page }) => {
    await signIn(page)
    const row = page.locator(`[data-schedule-name="${scheduleName}"]`)
    await open(page, '/schedules', row)
    await expectScreenOrder(page, [
      ...shell,
      /^Create schedule$/,
      /^(Pause|Resume|Trigger|Backfill|Edit|Delete) |: why$/,
      /^Schedules$/,
    ])
    test.skip(!hasActions(), 'schedule actions need a newer DBOS schema')
    await open(page, '/schedules', row)
    await tabTo(page, page.getByRole('button', { name: `Pause ${scheduleName}`, exact: true }))
    await page.keyboard.press('Enter')
    const confirm = page.locator('[data-confirm-action="pause"]')
    await expect(confirm).toBeEnabled()
    await tabTo(page, confirm)
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-action-done="pause"]')).toBeFocused()
    await expect(
      page.getByRole('button', { name: `Resume ${scheduleName}`, exact: true }),
    ).toBeVisible()
  })

  test('Executors: reach the table and leave the page', async ({ page }) => {
    await signIn(page)
    await open(page, '/executors', heading(page, 'Executors'))
    await expectScreenOrder(page, [...shell, /^Executors$/])
  })

  test('Audit log: filter the entries and clear the filter', async ({ page }) => {
    await signIn(page)
    const rows = page.getByRole('region', { name: 'Audit log' }).locator('tbody tr')
    await open(page, '/audit-log', rows)
    await expectScreenOrder(page, [
      ...shell,
      'Actor',
      'Actor id',
      'Action',
      'From (UTC)',
      'To (UTC)',
      'Apply filters',
      'Clear filters',
      /./,
    ])
    await open(page, '/audit-log', rows)
    await tabTo(page, page.getByLabel('Actor', { exact: true }))
    await page.keyboard.type('nobody-has-this-name')
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-state="empty"]')).toBeVisible()
    await tabTo(page, page.getByRole('button', { name: 'Clear filters' }))
    await page.keyboard.press('Enter')
    await expect(page.getByLabel('Actor', { exact: true })).toHaveValue('')
    await expect(rows.first()).toBeVisible()
  })

  test('Connections: check a connection, open the form and close it', async ({ page }) => {
    await signIn(page)
    const add = page.getByRole('button', { name: 'Add connection' })
    await open(page, '/connections', add)
    await expect(add).toBeEnabled()
    await expectScreenOrder(page, [...shell, 'Add connection', /^(Check|Edit|Delete) /])
    await open(page, '/connections', add)
    await expect(add).toBeEnabled()
    const check = page.getByRole('button', { name: `Check ${data.connectionName}`, exact: true })
    await tabTo(page, check)
    await page.keyboard.press('Enter')
    await expect(page.getByText(`Checked "${data.connectionName}".`)).toBeVisible()
    await expect(check).toBeFocused()

    await tabBackTo(page, add)
    await page.keyboard.press('Enter')
    const form = page.getByRole('form', { name: 'Add connection' })
    await expect(form.getByLabel('Name', { exact: true })).toBeFocused()
    await tabTo(page, form.getByRole('button', { name: 'Cancel' }))
    await page.keyboard.press('Enter')
    await expect(form).toBeHidden()
    await expect(add).toBeFocused()
  })

  test('Users: create a user, change the role and delete the user', async ({ page }) => {
    await signIn(page)
    const create = page.getByRole('button', { name: 'Create user' })
    await open(page, '/users', create)
    await expect(create).toBeEnabled()
    await expectScreenOrder(page, [
      ...shell,
      'New username',
      'Initial password',
      'New user role',
      'Create user',
      /^(Role for|Disable|Enable|Reset password|Delete) /,
    ])
    await open(page, '/users', create)
    await expect(create).toBeEnabled()
    const username = `kb-user-${data.tag}`
    const button = (name: string) =>
      page.getByRole('button', { name: `${name} ${username}`, exact: true })
    await tabTo(page, page.getByLabel('New username'))
    await page.keyboard.type(username)
    await page.keyboard.press('Tab')
    await page.keyboard.type(`keyboard-password-${data.tag}`)
    await page.keyboard.press('Enter')
    await expect(page.getByText(`Created ${username}`)).toBeVisible()

    const role = page.getByLabel(`Role for ${username}`)
    await tabTo(page, role)
    await page.keyboard.type('o')
    await expect(page.getByText(`Changed ${username} to operator`)).toBeVisible()
    await expect(role).toBeFocused()

    await tabTo(page, button('Reset password'))
    await page.keyboard.press('Enter')
    await expect(page.getByLabel(`New password for ${username}`)).toBeFocused()
    await tabTo(page, page.getByRole('button', { name: 'Cancel', exact: true }))
    await page.keyboard.press('Enter')
    await expect(button('Reset password')).toBeFocused()

    await tabTo(page, button('Delete'))
    await page.keyboard.press('Enter')
    await expect(button('Confirm delete')).toBeFocused()
    await page.keyboard.press('Space')
    await expect(page.getByText(`Deleted ${username}`)).toBeFocused()
    await expect(page.getByTestId(`user-${username}`)).toBeHidden()
  })

  test('Account: refuse a wrong password', async ({ page }) => {
    await signIn(page)
    const submit = page.locator('form').getByRole('button', { name: 'Change password' })
    await open(page, '/account', submit)
    await expectScreenOrder(page, [
      ...header,
      /^Time range$/,
      ...headerEnd,
      ...sections,
      'Current password',
      'New password',
      'Confirm new password',
      'Change password',
    ])
    await open(page, '/account', submit)
    await tabTo(page, page.getByLabel('Current password'))
    await page.keyboard.type('not-the-current-password')
    for (let field = 0; field < 2; field++) {
      await page.keyboard.press('Tab')
      await page.keyboard.type(`keyboard-password-${data.tag}`)
    }
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(submit).toBeFocused()
  })
})

const onWorkflow =
  (status: 'ENQUEUED' | 'SUCCESS', action: string) =>
  async (page: Page): Promise<Locator> => {
    await page.goto(`/workflows?workflow=${data.workflowWith(status)}`)
    return page.locator(`[data-action="${action}"]`)
  }

const onScreen =
  (path: string, control: (page: Page) => Locator) =>
  async (page: Page): Promise<Locator> => {
    await page.goto(path)
    return control(page)
  }

const scheduleButton = (action: string) =>
  onScreen('/schedules', (page) =>
    page.getByRole('button', { name: `${action} ${scheduleName}`, exact: true }),
  )

const openers: Record<string, (page: Page) => Promise<Locator>> = {
  'cancel a workflow': onWorkflow('ENQUEUED', 'cancel'),
  'delete a workflow': onWorkflow('SUCCESS', 'delete'),
  'fork a workflow': onWorkflow('SUCCESS', 'fork'),
  'rewind a workflow': onWorkflow('SUCCESS', 'rewind'),
  'enqueue a workflow': onScreen('/workflows', (page) => page.locator('[data-create="enqueue"]')),
  'send a message': onScreen('/workflows', (page) => page.locator('[data-create="send"]')),
  'delete a selection': async (page) => {
    await page.goto('/workflows')
    const all = page.locator('[data-select-loaded]')
    await tabTo(page, all)
    await page.keyboard.press('Space')
    await expect(all).toBeChecked()
    return page.locator('[data-bulk-action="delete"]')
  },
  'register a queue': onScreen('/queues', (page) => page.locator('[data-queue-register]')),
  'delete a queue': onScreen('/queues', (page) =>
    page.locator(`[data-queue-delete="${queueName}"]`),
  ),
  'create a schedule': onScreen('/schedules', (page) => page.locator('[data-create="schedule"]')),
  'backfill a schedule': scheduleButton('Backfill'),
  'delete a schedule': scheduleButton('Delete'),
  'delete a connection': onScreen('/connections', (page) =>
    page.getByRole('button', { name: `Delete ${data.connectionName}`, exact: true }),
  ),
}

test.describe('every dialog', () => {
  test('has an opener in this spec', () => {
    expect(Object.keys(openers).sort()).toEqual(dialogs.map((dialog) => dialog.name).sort())
  })

  for (const dialog of dialogs) {
    test(`${dialog.name}: focus moves in, Tab stays inside, Escape closes, focus returns`, async ({
      page,
    }) => {
      test.skip(
        dialog.needsActions && !hasActions(),
        `actions need DBOS schema ${firstActionSchema} or newer`,
      )
      await signIn(page)
      const find = openers[dialog.name]
      if (find === undefined) throw new Error(`no opener for ${dialog.name}`)
      const opener = await find(page)
      await expect(opener).toBeEnabled()
      await tabTo(page, opener)
      await page.keyboard.press('Enter')

      const box = page.getByRole('alertdialog')
      await expect(box).toBeFocused()
      await page.waitForLoadState('networkidle')
      for (const key of ['Tab', 'Shift+Tab']) {
        for (let press = 1; press <= 25; press++) {
          await page.keyboard.press(key)
          const inside = await box.evaluate((node) => node.contains(document.activeElement))
          expect(inside, `${key} ${press} left the dialog`).toBe(true)
        }
      }
      await page.keyboard.press('Escape')
      await expect(box).toBeHidden()
      await expect(opener).toBeFocused()
    })
  }
})

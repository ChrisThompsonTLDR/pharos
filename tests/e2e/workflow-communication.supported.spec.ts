import { randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `wfc_${tag}`
const connectionName = `workflow-communication-${tag}`
const pane = '[data-pane="selected"]'
const inlineLimit = 262_144
const created = Date.now() - 60_000

const markup = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>'
const pickleText = 'gASVCgAAAAAAAACMBnBpY2tsZZQu'
const big = `"${'y'.repeat(inlineLimit)}"`

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)
const idOf = (key: string) => `com-${tag}-${key}`

async function insertSeeds() {
  await withClient(adminFor(clone), async (c) => {
    for (const key of ['empty', 'mixed', 'long']) {
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, application_version, application_name, executor_id,
            created_at, updated_at, started_at_epoch_ms, completed_at)
         values ($1, 'SUCCESS', $2, 'com-v1', 'com-app', 'exec-com', $3, $3, $3, $3)`,
        [idOf(key), `communication.${key}`, created],
      )
    }
    const mixed = idOf('mixed')
    await c.query(
      `insert into dbos.workflow_events (workflow_uuid, key, value, serialization) values
         ($1, 'markup', $2, 'portable_json'),
         ($1, 'pickled', $3, 'py_pickle'),
         ($1, 'huge', $4, 'portable_json'),
         ($1, 'yaml', 'secret-looking: event', 'yaml_v2')`,
      [mixed, JSON.stringify({ m: markup }), pickleText, big],
    )
    await c.query(
      `insert into dbos.notifications
         (destination_uuid, topic, message, created_at_epoch_ms, serialization, consumed)
       values ($1, 'approval', $2, $3, 'portable_json', true)`,
      [mixed, JSON.stringify('go ahead'), created + 5],
    )
    const long = idOf('long')
    await c.query(
      `insert into dbos.workflow_events_history (workflow_uuid, function_id, key, value, serialization)
       select $1, g, 'tick', to_jsonb(g)::text, 'portable_json' from generate_series(1, 450) g`,
      [long],
    )
    await c.query(
      `insert into dbos.streams (workflow_uuid, key, value, "offset", serialization)
       select $1, 'long', to_jsonb(g)::text, g, 'portable_json' from generate_series(0, 449) g`,
      [long],
    )
  })
}

type Row = Record<string, string | number | boolean | null>

async function rows(sql: string, params: unknown[]): Promise<Row[]> {
  return withClient(adminFor(clone), async (c) => (await c.query(sql, params)).rows as Row[])
}

const closedMarkers = ['"__DBOS_STREAM_CLOSED__"', '__DBOS_STREAM_CLOSED__']
const isMarker = (row: Row) => closedMarkers.includes(String(row.value))

function displayed(row: Row): unknown {
  const parsed = JSON.parse(String(row.value))
  if (row.serialization === 'js_superjson') return parsed.json
  if (row.serialization === 'portable_json') return parsed
  throw new Error(`no way to compare a ${row.serialization} value`)
}

function sizeWords(bytes: number): string {
  if (bytes < 1_024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
  const kibibytes = Math.round(bytes / 1_024)
  if (kibibytes < 1_024) return `${kibibytes} KiB`
  return `${(bytes / 1_048_576).toFixed(1)} MiB`
}

async function fixtureWorkflow(name: string, app: string): Promise<string> {
  const found = await rows(
    `select workflow_uuid from dbos.workflow_status
      where name = $1 and application_name = $2 and status = 'SUCCESS'
      order by created_at limit 1`,
    [name, app],
  )
  const id = found[0]?.workflow_uuid
  if (typeof id !== 'string') throw new Error(`the fixture has no finished ${name} of ${app}`)
  return id
}

async function signIn(page: Page) {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  await page.getByLabel('Username').fill(stack.uiAdmin.username)
  await page.getByLabel('Password').fill(stack.uiAdmin.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Connection')).toBeVisible()
}

async function open(page: Page, id: string) {
  await page.goto(`/workflows?workflow=${id}`)
  if (new URL(page.url()).pathname.startsWith('/login')) {
    await signIn(page)
    await page.goto(`/workflows?workflow=${id}`)
  }
  await expect(page.locator(pane).locator('[data-selected-id]')).toHaveText(id)
  await page.getByRole('tab', { name: 'Events and streams' }).click()
  await expect(page.locator(`${pane} [data-slot="communication"]`)).toBeVisible()
}

const section = (page: Page, id: string) =>
  page.locator(`${pane} [data-communication-section="${id}"]`)
const item = (page: Page, sectionId: string, kind: string, key: string) =>
  section(page, sectionId).locator(`[data-communication-item="${kind}"][data-key="${key}"]`)

test.beforeAll(async () => {
  const id = test.info().project.name.replace(/^ui-supported-/, '')
  const found = stack.fixtures.find((f) => f.id === id)
  if (found === undefined) throw new Error(`the stack has no fixture ${id}`)
  fixture = found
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

test.use({ viewport: { width: 1440, height: 900 } })

test.describe('the events and streams tab', () => {
  test('shows what a TypeScript application wrote, matching the database', async ({ page }) => {
    const id = await fixtureWorkflow('process_order', fixture.typescriptApp.name)
    const events = await rows(
      'select key, value, serialization from dbos.workflow_events where workflow_uuid = $1 order by key',
      [id],
    )
    const history = await rows(
      `select function_id, key, value, serialization from dbos.workflow_events_history
        where workflow_uuid = $1 order by function_id, key`,
      [id],
    )
    const streamRows = await rows(
      `select "offset", value, serialization from dbos.streams
        where workflow_uuid = $1 and key = 'audit' order by "offset"`,
      [id],
    )
    expect(events.length).toBeGreaterThan(0)
    expect(history.length).toBeGreaterThan(0)
    await open(page, id)

    await expect(section(page, 'events').locator('[data-communication-total]')).toHaveAttribute(
      'data-communication-total',
      String(events.length),
    )
    for (const event of events) {
      const shown =
        (await item(page, 'events', 'event', String(event.key))
          .locator('[data-payload-text]')
          .textContent()) ?? ''
      expect(JSON.parse(shown)).toEqual(displayed(event))
    }

    await expect(section(page, 'history').locator('[data-communication-total]')).toHaveAttribute(
      'data-communication-total',
      String(history.length),
    )
    const historyItems = section(page, 'history').locator('[data-communication-item="history"]')
    await expect(historyItems).toHaveCount(history.length)
    for (const [index, entry] of history.entries()) {
      const shown = historyItems.nth(index)
      await expect(shown).toHaveAttribute('data-step', String(entry.function_id))
      await expect(shown).toHaveAttribute('data-key', String(entry.key))
      const text = (await shown.locator('[data-payload-text]').textContent()) ?? ''
      expect(JSON.parse(text)).toEqual(displayed(entry))
    }

    const written = streamRows.filter((r) => !isMarker(r))
    const marker = streamRows.filter(isMarker)
    expect(marker).toHaveLength(1)
    const audit = item(page, 'streams', 'stream', 'audit')
    await expect(audit.locator('[data-stream-values]')).toHaveText(
      `${written.length} ${written.length === 1 ? 'value' : 'values'}, closed`,
    )
    await audit.locator('[data-communication-stream-toggle]').click()
    const values = section(page, 'streams').locator('[data-communication-item="stream-value"]')
    await expect(values).toHaveCount(written.length)
    for (const [index, value] of written.entries()) {
      const shown = (await values.nth(index).locator('[data-payload-text]').textContent()) ?? ''
      expect(JSON.parse(shown)).toEqual(displayed(value))
    }
    await expect(
      section(page, 'streams').locator('[data-communication-item="stream-closed"]'),
    ).toHaveCount(1)
    await expect(section(page, 'streams')).not.toContainText('__DBOS_STREAM_CLOSED__')
  })

  test('shows what a Python application wrote as pickled, not decoded, with its size', async ({
    page,
  }) => {
    const id = await fixtureWorkflow('process_order', fixture.pythonApp.name)
    const events = await rows(
      `select key, serialization, octet_length(value)::int as bytes, value
         from dbos.workflow_events where workflow_uuid = $1 order by key`,
      [id],
    )
    const history = await rows(
      `select function_id, key, serialization, octet_length(value)::int as bytes
         from dbos.workflow_events_history where workflow_uuid = $1 order by function_id, key`,
      [id],
    )
    const streamRows = await rows(
      `select "offset", value, serialization, octet_length(value)::int as bytes
         from dbos.streams where workflow_uuid = $1 and key = 'audit' order by "offset"`,
      [id],
    )
    expect(events.every((e) => e.serialization === 'py_pickle')).toBe(true)
    expect(history.length).toBeGreaterThan(0)
    expect(history.every((h) => h.serialization === 'py_pickle')).toBe(true)
    const written = streamRows.filter((r) => !isMarker(r))
    expect(written.length).toBeGreaterThan(0)
    expect(written.every((r) => r.serialization === 'py_pickle')).toBe(true)
    expect(streamRows.filter(isMarker)).toHaveLength(1)

    await open(page, id)
    for (const event of events) {
      const shown = item(page, 'events', 'event', String(event.key))
      await expect(shown).toContainText('pickled, not decoded')
      await expect(shown.locator('[data-payload-size]')).toHaveText(sizeWords(Number(event.bytes)))
      await expect(shown.locator('[data-payload-text]')).toHaveCount(0)
    }
    const historyItems = section(page, 'history').locator('[data-communication-item="history"]')
    await expect(historyItems).toHaveCount(history.length)
    await expect(historyItems.locator('[data-payload-text]')).toHaveCount(0)
    await expect(historyItems.first()).toContainText('pickled, not decoded')

    const audit = item(page, 'streams', 'stream', 'audit')
    await expect(audit.locator('[data-stream-values]')).toHaveText(
      `${written.length} ${written.length === 1 ? 'value' : 'values'}, closed`,
    )
    await audit.locator('[data-communication-stream-toggle]').click()
    const values = section(page, 'streams').locator('[data-communication-item="stream-value"]')
    await expect(values).toHaveCount(written.length)
    for (const [index, value] of written.entries()) {
      const shown = values.nth(index)
      await expect(shown).toContainText('pickled, not decoded')
      await expect(shown.locator('[data-payload-size]')).toHaveText(sizeWords(Number(value.bytes)))
      await expect(shown.locator('[data-payload-text]')).toHaveCount(0)
    }
    await expect(
      section(page, 'streams').locator('[data-communication-item="stream-closed"]'),
    ).toHaveCount(1)
    const html = await page.content()
    for (const event of events) expect(html).not.toContain(String(event.value))
  })

  for (const language of ['typescript', 'python'] as const) {
    test(`shows the unread notification of a ${language} workflow that waits for a message`, async ({
      page,
    }) => {
      const app = language === 'python' ? fixture.pythonApp.name : fixture.typescriptApp.name
      const found = await rows(
        `select n.destination_uuid, n.topic, n.consumed, n.serialization, n.message,
                octet_length(n.message)::int as bytes, n.created_at_epoch_ms::text as at
           from dbos.notifications n
           join dbos.workflow_status w on w.workflow_uuid = n.destination_uuid
          where w.application_name = $1 and w.name = 'waits_for_message'
          order by n.created_at_epoch_ms limit 1`,
        [app],
      )
      const stored = found[0]
      if (stored === undefined) throw new Error(`the fixture has no notification for ${app}`)
      expect(stored.topic).toBe('ignored-topic')
      expect(stored.consumed).toBe(false)
      await open(page, String(stored.destination_uuid))
      const shown = section(page, 'notifications').locator(
        '[data-communication-item="notification"]',
      )
      await expect(shown).toHaveCount(1)
      await expect(shown.locator('[data-notification-topic]')).toContainText('ignored-topic')
      await expect(shown.locator('[data-consumed]')).toHaveAttribute('data-consumed', 'false')
      await expect(shown.locator('[data-notification-time]')).toHaveAttribute(
        'datetime',
        new Date(Number(stored.at)).toISOString(),
      )
      const { message, serialization } = stored
      if (message === undefined) throw new Error('the stored notification has no message column')
      if (serialization === undefined) {
        throw new Error('the stored notification has no serialization column')
      }
      if (stored.serialization === 'py_pickle') {
        await expect(shown).toContainText('pickled, not decoded')
        await expect(shown.locator('[data-payload-size]')).toHaveText(
          sizeWords(Number(stored.bytes)),
        )
      } else {
        const text = (await shown.locator('[data-payload-text]').textContent()) ?? ''
        expect(JSON.parse(text)).toEqual(displayed({ value: message, serialization }))
        expect(JSON.parse(text)).toBe('unread note')
      }
    })
  }

  test('shows three empty states for a workflow with nothing, and no error', async ({ page }) => {
    await open(page, idOf('empty'))
    for (const id of ['events', 'streams', 'notifications']) {
      await expect(section(page, id).locator('[data-communication-empty]')).toBeVisible()
    }
    await expect(section(page, 'history')).toHaveCount(0)
    await expect(page.locator(`${pane} [role="alert"]`)).toHaveCount(0)
  })

  test('escapes markup, names a pickle and an unknown format, and loads a value over 256 KiB only on request', async ({
    page,
  }) => {
    const loads: string[] = []
    await page.route('**/api/workflow-communication-value?*', async (route) => {
      loads.push(route.request().url())
      await route.continue()
    })
    await open(page, idOf('mixed'))
    expect(await page.content()).not.toContain('<img src=x')
    await expect(item(page, 'events', 'event', 'markup')).toContainText('<img src=x')
    expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined()
    await expect(item(page, 'events', 'event', 'pickled')).toContainText('pickled, not decoded')
    await expect(item(page, 'events', 'event', 'pickled')).toContainText(
      `${pickleText.length} bytes`,
    )
    await expect(item(page, 'events', 'event', 'yaml').locator('[data-payload-format]')).toHaveText(
      'yaml_v2',
    )
    expect(await page.content()).not.toContain('secret-looking')

    const huge = item(page, 'events', 'event', 'huge')
    await expect(huge.locator('[data-payload-text]')).toHaveCount(0)
    await page.waitForTimeout(1_000)
    expect(loads).toHaveLength(0)
    await huge.locator('[data-payload-load]').click()
    await expect(huge.locator('[data-payload-text]')).toBeVisible()
    const shown = (await huge.locator('[data-payload-text]').textContent()) ?? ''
    expect(shown.length).toBe(big.length)
    expect(loads).toHaveLength(1)

    const notification = section(page, 'notifications').locator(
      '[data-communication-item="notification"]',
    )
    await expect(notification.locator('[data-notification-topic]')).toContainText('approval')
    await expect(notification.locator('[data-consumed]')).toHaveAttribute('data-consumed', 'true')
  })

  test('pages a long history and a long stream 200 at a time with the total shown', async ({
    page,
  }) => {
    await open(page, idOf('long'))
    const history = section(page, 'history')
    await expect(history.locator('[data-communication-shown]')).toHaveAttribute(
      'data-communication-shown',
      '200',
    )
    await expect(history.locator('[data-communication-shown]')).toHaveAttribute(
      'data-communication-of',
      '450',
    )
    await expect(history).toContainText('Showing 200 of 450 changes')
    await history.locator('[data-communication-more="history"]').click()
    await expect(history).toContainText('Showing 400 of 450 changes')
    await history.locator('[data-communication-more="history"]').click()
    await expect(history).toContainText('Showing 450 of 450 changes')
    await expect(history.locator('[data-communication-more="history"]')).toHaveCount(0)
    await expect(history.locator('[data-communication-item="history"]')).toHaveCount(450)

    const stream = item(page, 'streams', 'stream', 'long')
    await stream.locator('[data-communication-stream-toggle]').click()
    const values = stream.locator('[data-communication-stream-values]')
    await expect(values).toContainText('Showing 200 of 450 values')
    await values.locator('[data-communication-more="stream-values"]').click()
    await expect(values).toContainText('Showing 400 of 450 values')
  })
})

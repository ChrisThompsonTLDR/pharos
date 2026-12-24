import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDbosDatabase, type DbosDatabase } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const inlineLimit = 262_144
const created = Date.now() - 600_000

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }
type Part = { kind: string; bytes?: number; text?: string; serialization?: string; format?: string }
type Page<Item> = { items: Item[]; next: unknown }
type First = {
  kind: 'first'
  pageSize: number
  inlineLimitBytes: number
  loadLimitBytes: number
  communication: {
    totals: { events: number; history: number; streams: number; notifications: number }
    events: Page<{ key: string; value: Part }>
    history: Page<{ step: number; key: string; value: Part }>
    streams: Page<{ key: string; values: number; closed: boolean }>
    notifications: Page<{
      id: string
      topic: string | null
      consumed: boolean
      consumedByStep: number | null
      createdAt: number
      message: Part
    }>
  }
}

let store: TestDatabase
let server: Server
let data: DbosDatabase
let admin: Signed
let viewer: Signed

async function signIn(username: string, password: string): Promise<Signed> {
  const csrf = await fetch(`${server.baseUrl}/api/auth/csrf`)
  const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const response = await fetch(`${server.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, cookie: loginCookie },
    body: JSON.stringify({ username, password }),
  })
  expect(response.status).toBe(200)
  const cookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const body = (await response.json()) as { csrfToken: string }
  return { cookie, csrfToken: body.csrfToken }
}

async function call(who: Signed | null, method: string, path: string, body?: unknown) {
  const response = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(who === null ? {} : { cookie: who.cookie, 'x-csrf-token': who.csrfToken }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text)
  } catch {
    json = {}
  }
  return { status: response.status, text, json } satisfies Reply
}

const address = (params: Record<string, string>) =>
  `/api/workflow-communication?${new URLSearchParams(params)}`

async function first(id: string, who: Signed = admin) {
  const reply = await call(who, 'GET', address({ id }))
  expect(reply.status, reply.text.slice(0, 200)).toBe(200)
  return { reply, body: reply.json as unknown as First }
}

async function more(id: string, section: string, after: string) {
  const reply = await call(admin, 'GET', address({ id, section, after }))
  expect(reply.status, reply.text.slice(0, 200)).toBe(200)
  return reply.json as unknown as {
    kind: 'more'
    section: string
    page: Page<Record<string, unknown>>
  }
}

async function loaded(params: Record<string, string>) {
  const reply = await call(
    admin,
    'GET',
    `/api/workflow-communication-value?${new URLSearchParams(params)}`,
  )
  expect(reply.status, reply.text.slice(0, 200)).toBe(200)
  return reply.json as unknown as { value: Part; loadLimitBytes: number }
}

const json = (value: unknown) => JSON.stringify(value)
const superjson = (value: unknown) =>
  JSON.stringify({ json: value, __dbos_serializer: 'superjson' })
const pickleText = 'gASVCgAAAAAAAACMBnBpY2tsZZQu'
const big = `"${'y'.repeat(inlineLimit)}"`
const pad = (n: number) => String(n).padStart(4, '0')

async function seed() {
  await data.admin(async (c) => {
    for (const id of ['wf-full', 'wf-long', 'wf-empty', 'wf-big', 'wf-budget']) {
      await c.query(
        `INSERT INTO dbos.workflow_status (workflow_uuid, status, name, created_at, updated_at)
         VALUES ($1, 'SUCCESS', 'checkout', $2, $2)`,
        [id, created],
      )
    }
    await c.query(
      `INSERT INTO dbos.workflow_events (workflow_uuid, key, value, serialization) VALUES
         ('wf-full', 'stage', $1, 'portable_json'),
         ('wf-full', 'ts-count', $2, 'js_superjson'),
         ('wf-full', 'py-object', $3, 'py_pickle'),
         ('wf-full', 'odd-format', 'a: b', 'yaml_v2'),
         ('wf-full', 'markup', $4, 'portable_json'),
         ('wf-big', 'huge', $5, 'portable_json')`,
      [
        json('charged'),
        superjson({ count: 7 }),
        pickleText,
        json('<img src=x onerror=alert(1)>'),
        big,
      ],
    )
    await c.query(
      `INSERT INTO dbos.workflow_events_history
         (workflow_uuid, function_id, key, value, serialization) VALUES
         ('wf-full', 3, 'stage', $1, 'portable_json'),
         ('wf-full', 4, 'stage', $2, 'portable_json'),
         ('wf-full', 4, 'attempt', $3, 'py_pickle')`,
      [json('validated'), json('charged'), pickleText],
    )
    await c.query(
      `INSERT INTO dbos.streams (workflow_uuid, key, value, "offset", function_id, serialization) VALUES
         ('wf-full', 'audit', $1, 0, 5, 'portable_json'),
         ('wf-full', 'audit', $2, 1, 6, 'portable_json'),
         ('wf-full', 'audit', $3, 2, 7, 'portable_json'),
         ('wf-full', 'blob', $4, 0, 8, 'py_pickle'),
         ('wf-full', 'legacy', $5, 0, 9, NULL),
         ('wf-full', 'legacy', $6, 1, 10, NULL)`,
      [
        json('order 1 charged'),
        json('order 1 shipped'),
        json('__DBOS_STREAM_CLOSED__'),
        pickleText,
        'old value',
        '__DBOS_STREAM_CLOSED__',
      ],
    )
    await c.query(
      `INSERT INTO dbos.notifications
         (destination_uuid, topic, message, created_at_epoch_ms, serialization, consumed,
          consumed_by_function_id) VALUES
         ('wf-full', 'approval', $1, $4, 'portable_json', true, 5),
         ('wf-full', '__null__topic__', $2, $5, 'js_superjson', false, NULL),
         ('wf-full', 'ignored-topic', $3, $6, 'py_pickle', false, NULL),
         ('someone-else', 'approval', $1, $4, 'portable_json', false, NULL)`,
      [
        json('go ahead'),
        superjson('plain note'),
        pickleText,
        created + 1_000,
        created + 2_000,
        created + 3_000,
      ],
    )
    await c.query(
      `INSERT INTO dbos.workflow_events (workflow_uuid, key, value, serialization)
       SELECT 'wf-budget', 'k' || lpad(g::text, 3, '0'), '"' || repeat('z', 200000) || '"', 'portable_json'
         FROM generate_series(0, 59) g`,
    )
    await c.query(
      `INSERT INTO dbos.streams (workflow_uuid, key, value, "offset", serialization)
       SELECT 'wf-budget', 'big', '"' || repeat('z', 200000) || '"', g, 'portable_json'
         FROM generate_series(0, 59) g`,
    )
    await c.query(
      `INSERT INTO dbos.workflow_events (workflow_uuid, key, value, serialization)
       SELECT 'wf-long', 'k' || lpad(g::text, 4, '0'), '"v"', 'portable_json'
         FROM generate_series(0, 449) g`,
    )
    await c.query(
      `INSERT INTO dbos.workflow_events_history (workflow_uuid, function_id, key, value, serialization)
       SELECT 'wf-long', g / 2, 'k' || (g % 2), '"v"', 'portable_json'
         FROM generate_series(0, 449) g`,
    )
    await c.query(
      `INSERT INTO dbos.streams (workflow_uuid, key, value, "offset", serialization)
       SELECT 'wf-long', 'long', '"v"', g, 'portable_json'
         FROM generate_series(0, 449) g`,
    )
    await c.query(
      `INSERT INTO dbos.streams (workflow_uuid, key, value, "offset", serialization)
       SELECT 'wf-long', 's' || lpad(g::text, 4, '0'), '"v"', 0, 'portable_json'
         FROM generate_series(0, 249) g`,
    )
    await c.query(
      `INSERT INTO dbos.notifications (destination_uuid, topic, message, created_at_epoch_ms, serialization)
       SELECT 'wf-long', 't', '"v"', $1::bigint + g, 'portable_json'
         FROM generate_series(0, 449) g`,
      [created],
    )
  })
}

describe.each([125, 132])(
  'the events and streams endpoint at DBOS schema version %i',
  (version) => {
    beforeAll(async () => {
      store = await createDatabase()
      data = await createDbosDatabase(version, { workflowTables: true, communicationTables: true })
      server = await startServer({
        PHAROS_STORE_URL: store.url,
        PHAROS_AUTH_MODE: 'local',
        PHAROS_ADMIN_USERNAME: 'admin',
        PHAROS_ADMIN_PASSWORD: adminPassword,
        PHAROS_POLL_DETAIL_SECONDS: '3',
      })
      const client = new pg.Client({ connectionString: store.url })
      await client.connect()
      try {
        await client.query(
          'INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)',
          ['vera', await hashPassword(viewerPassword), 'viewer'],
        )
      } finally {
        await client.end()
      }
      admin = await signIn('admin', adminPassword)
      viewer = await signIn('vera', viewerPassword)
      await seed()
      const read = await data.makeRole('read')
      const write = await data.makeRole('write')
      const saved = await call(admin, 'POST', '/api/connections', {
        name: 'communication',
        readUrl: read.url,
        writeUrl: write.url,
      })
      expect(saved.status).toBe(201)
      const id = String(saved.json.id)
      expect((await call(admin, 'PUT', '/api/active-connection', { id })).status).toBe(200)
      expect((await call(viewer, 'PUT', '/api/active-connection', { id })).status).toBe(200)
    }, 120_000)

    afterAll(async () => {
      await server?.stop()
      await store?.drop()
      await data?.drop()
    })

    it('is refused without a session and open to a viewer', async () => {
      expect((await call(null, 'GET', address({ id: 'wf-full' }))).status).toBe(401)
      expect((await first('wf-full', viewer)).reply.status).toBe(200)
    })

    it('returns totals that match the tables, counting streams by key and only this workflow', async () => {
      const { body } = await first('wf-full')
      const counts = await data.admin(async (c) => {
        const one = async (sql: string) =>
          Number((await c.query<{ n: string }>(sql, ['wf-full'])).rows[0]?.n)
        return {
          events: await one(
            'SELECT count(*) AS n FROM dbos.workflow_events WHERE workflow_uuid = $1',
          ),
          history: await one(
            'SELECT count(*) AS n FROM dbos.workflow_events_history WHERE workflow_uuid = $1',
          ),
          streams: await one(
            'SELECT count(DISTINCT key) AS n FROM dbos.streams WHERE workflow_uuid = $1',
          ),
          notifications: await one(
            'SELECT count(*) AS n FROM dbos.notifications WHERE destination_uuid = $1',
          ),
        }
      })
      expect(body.communication.totals).toEqual(counts)
      expect(counts).toEqual({ events: 5, history: 3, streams: 3, notifications: 3 })
      expect(body.pageSize).toBe(200)
      expect(body.inlineLimitBytes).toBe(inlineLimit)
    })

    it('shows each event as the database stores it, by format', async () => {
      const { body, reply } = await first('wf-full')
      const events = new Map(body.communication.events.items.map((e) => [e.key, e.value]))
      expect([...events.keys()]).toEqual(
        (
          await data.admin((c) =>
            c.query<{ key: string }>(
              "SELECT key FROM dbos.workflow_events WHERE workflow_uuid = 'wf-full' ORDER BY key",
            ),
          )
        ).rows.map((r) => r.key),
      )
      expect(events.get('stage')).toMatchObject({ kind: 'json', text: json('charged') })
      expect(events.get('ts-count')).toMatchObject({
        kind: 'json',
        serialization: 'js_superjson',
        text: superjson({ count: 7 }),
      })
      expect(events.get('py-object')).toEqual({ kind: 'pickled', bytes: pickleText.length })
      expect(events.get('odd-format')).toEqual({ kind: 'unknown', format: 'yaml_v2', bytes: 4 })
      expect(reply.text).not.toContain(pickleText)
    })

    it('shows the event history in step order with the step each value was set at', async () => {
      const { body } = await first('wf-full')
      expect(body.communication.history.items).toEqual([
        { step: 3, key: 'stage', value: expect.objectContaining({ text: json('validated') }) },
        { step: 4, key: 'attempt', value: { kind: 'pickled', bytes: pickleText.length } },
        { step: 4, key: 'stage', value: expect.objectContaining({ text: json('charged') }) },
      ])
    })

    it('lists streams with their number of values, and pages the values of one stream', async () => {
      const { body } = await first('wf-full')
      expect(body.communication.streams.items).toEqual([
        { key: 'audit', values: 2, closed: true },
        { key: 'blob', values: 1, closed: false },
        { key: 'legacy', values: 1, closed: true },
      ])
      const reply = await call(
        admin,
        'GET',
        address({ id: 'wf-full', section: 'stream-values', key: 'audit' }),
      )
      const page = (
        reply.json as unknown as { page: Page<{ offset: number; closing: boolean; value: Part }> }
      ).page
      expect(page.items.map((v) => [v.offset, v.closing, v.value.text])).toEqual([
        [0, false, json('order 1 charged')],
        [1, false, json('order 1 shipped')],
        [2, true, json('__DBOS_STREAM_CLOSED__')],
      ])
      expect(page.next).toBeNull()
      const legacy = await call(
        admin,
        'GET',
        address({ id: 'wf-full', section: 'stream-values', key: 'legacy' }),
      )
      const old = (legacy.json as unknown as { page: Page<{ offset: number; closing: boolean }> })
        .page
      expect(old.items.map((v) => [v.offset, v.closing])).toEqual([
        [0, false],
        [1, true],
      ])
    })

    it('shows notifications to this workflow only, oldest first, with topic, consumed and time', async () => {
      const { body } = await first('wf-full')
      expect(
        body.communication.notifications.items.map((n) => [
          n.topic,
          n.consumed,
          n.consumedByStep,
          n.createdAt,
        ]),
      ).toEqual([
        ['approval', true, 5, created + 1_000],
        [null, false, null, created + 2_000],
        ['ignored-topic', false, null, created + 3_000],
      ])
      expect(body.communication.notifications.items[0]?.message.text).toBe(json('go ahead'))
      expect(body.communication.notifications.items[2]?.message).toEqual({
        kind: 'pickled',
        bytes: pickleText.length,
      })
    })

    it('sends no text for a value over 256 KiB and loads it, equal to the database, on request', async () => {
      const { body, reply } = await first('wf-big')
      const huge = body.communication.events.items[0]?.value
      expect(huge).toEqual({ kind: 'large', serialization: 'portable_json', bytes: big.length })
      expect(reply.text).not.toContain('yyyyyyyyyy')
      const loadedValue = await loaded({ id: 'wf-big', kind: 'event', key: 'huge' })
      expect(loadedValue.value.text).toBe(big)
    })

    it('loads a value by its place for every kind, and never loads a pickle', async () => {
      expect(
        (await loaded({ id: 'wf-full', kind: 'history', step: '3', key: 'stage' })).value,
      ).toMatchObject({
        text: json('validated'),
      })
      expect(
        (await loaded({ id: 'wf-full', kind: 'stream', key: 'audit', offset: '1' })).value,
      ).toMatchObject({
        text: json('order 1 shipped'),
      })
      const message = (await first('wf-full')).body.communication.notifications.items[0]?.id ?? ''
      expect((await loaded({ id: 'wf-full', kind: 'notification', message })).value).toMatchObject({
        text: json('go ahead'),
      })
      const pickled = await loaded({ id: 'wf-full', kind: 'event', key: 'py-object' })
      expect(pickled.value).toEqual({ kind: 'pickled', bytes: pickleText.length })
    })

    it('keeps a page of many large values small: text only up to the budget, the rest loads on request', async () => {
      const { body, reply } = await first('wf-budget')
      const items = body.communication.events.items
      expect(body.communication.totals.events).toBe(60)
      expect(items).toHaveLength(60)
      const inline = items.filter((e) => e.value.kind === 'json')
      const left = items.filter((e) => e.value.kind === 'large')
      expect(inline.length).toBeGreaterThan(0)
      expect(inline.length).toBeLessThanOrEqual(5)
      expect(inline.length + left.length).toBe(60)
      expect(left.every((e) => e.value.bytes === 200_002)).toBe(true)
      expect(inline.map((e) => e.key)).toEqual(items.slice(0, inline.length).map((e) => e.key))
      expect(reply.text.length).toBeLessThan(1_500_000)
      const loadedValue = await loaded({ id: 'wf-budget', kind: 'event', key: 'k059' })
      expect(loadedValue.value.text?.length).toBe(200_002)

      const streamReply = await call(
        admin,
        'GET',
        address({ id: 'wf-budget', section: 'stream-values', key: 'big' }),
      )
      expect(streamReply.status).toBe(200)
      expect(streamReply.text.length).toBeLessThan(1_500_000)
    })

    it('answers 404 for a value that does not exist', async () => {
      const reply = await call(
        admin,
        'GET',
        `/api/workflow-communication-value?${new URLSearchParams({ id: 'wf-full', kind: 'event', key: 'nope' })}`,
      )
      expect(reply.status).toBe(404)
    })

    it('shows empty sections, not an error, for a workflow with nothing', async () => {
      const { body } = await first('wf-empty')
      expect(body.communication.totals).toEqual({
        events: 0,
        history: 0,
        streams: 0,
        notifications: 0,
      })
      for (const section of ['events', 'history', 'streams', 'notifications'] as const) {
        expect(body.communication[section]).toEqual({ items: [], next: null })
      }
    })

    it('pages 200 at a time with the exact total, keeping every row once', async () => {
      const { body } = await first('wf-long')
      expect(body.communication.totals).toEqual({
        events: 450,
        history: 450,
        streams: 251,
        notifications: 450,
      })
      expect(body.communication.events.items).toHaveLength(200)
      expect(body.communication.history.items).toHaveLength(200)
      expect(body.communication.streams.items).toHaveLength(200)
      expect(body.communication.notifications.items).toHaveLength(200)

      const events = [...body.communication.events.items.map((e) => e.key)]
      let next = body.communication.events.next as string | null
      while (next !== null) {
        const page = await more('wf-long', 'events', next)
        events.push(...page.page.items.map((e) => String(e.key)))
        next = page.page.next as string | null
      }
      expect(events).toEqual(Array.from({ length: 450 }, (_, i) => `k${pad(i)}`))

      const steps: string[] = body.communication.history.items.map((h) => `${h.step}:${h.key}`)
      let historyNext = body.communication.history.next as { step: number; key: string } | null
      while (historyNext !== null) {
        const page = await more('wf-long', 'history', `${historyNext.step}:${historyNext.key}`)
        steps.push(...page.page.items.map((h) => `${h.step}:${h.key}`))
        historyNext = page.page.next as { step: number; key: string } | null
      }
      expect(steps).toHaveLength(450)
      expect(new Set(steps).size).toBe(450)

      const times: number[] = body.communication.notifications.items.map((n) => n.createdAt)
      let notificationNext = body.communication.notifications.next as {
        createdAt: number
        id: string
      } | null
      while (notificationNext !== null) {
        const page = await more(
          'wf-long',
          'notifications',
          `${notificationNext.createdAt}:${notificationNext.id}`,
        )
        times.push(...page.page.items.map((n) => Number(n.createdAt)))
        notificationNext = page.page.next as { createdAt: number; id: string } | null
      }
      expect(times).toEqual(Array.from({ length: 450 }, (_, i) => created + i))

      const keys = body.communication.streams.items.map((s) => s.key)
      const streamPage = await more('wf-long', 'streams', body.communication.streams.next as string)
      expect(keys.length + streamPage.page.items.length).toBe(251)
      expect(streamPage.page.next).toBeNull()
    })

    it('pages the values of a long stream 200 at a time by offset', async () => {
      const page = async (after?: number) => {
        const params: Record<string, string> = {
          id: 'wf-long',
          section: 'stream-values',
          key: 'long',
        }
        if (after !== undefined) {
          params.after = String(after)
        }
        const reply = await call(admin, 'GET', address(params))
        expect(reply.status).toBe(200)
        return (reply.json as unknown as { page: Page<{ offset: number }> }).page
      }
      const one = await page()
      expect(one.items.map((v) => v.offset)).toEqual(Array.from({ length: 200 }, (_, i) => i))
      expect(one.next).toBe(199)
      const two = await page(199)
      expect(two.items[0]?.offset).toBe(200)
      const three = await page(399)
      expect(three.items).toHaveLength(50)
      expect(three.next).toBeNull()
    })

    it.each([
      ['a missing id', {}],
      ['an unknown section', { id: 'wf-full', section: 'nope' }],
      ['a history cursor with no step', { id: 'wf-full', section: 'history', after: 'stage' }],
      [
        'a notification cursor with no id',
        { id: 'wf-full', section: 'notifications', after: '12' },
      ],
      ['a stream without a key', { id: 'wf-full', section: 'stream-values' }],
      ['a negative offset', { id: 'wf-full', section: 'stream-values', key: 'a', after: '-1' }],
    ])('refuses %s with a 400', async (_label, params) => {
      const reply = await call(admin, 'GET', address(params as Record<string, string>))
      expect(reply.status).toBe(400)
      expect(reply.json.error).toBe('bad_request')
    })

    it('keeps writes admin-only', async () => {
      expect((await call(viewer, 'POST', address({ id: 'wf-full' }), {})).status).toBe(403)
    })
  },
)

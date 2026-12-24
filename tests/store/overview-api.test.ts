import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDbosDatabase, type DbosDatabase, insertWorkflows, type NewWorkflow } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; json: Record<string, unknown> }

let store: TestDatabase
let server: Server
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
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(await response.text())
  } catch {
    json = {}
  }
  return { status: response.status, json } satisfies Reply
}

async function connect(who: Signed, name: string, db: DbosDatabase): Promise<string> {
  const read = await db.makeRole('read')
  const write = await db.makeRole('write')
  const created = await call(who, 'POST', '/api/connections', {
    name,
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(created.status).toBe(201)
  return String(created.json.id)
}

async function activate(who: Signed, id: string) {
  expect((await call(who, 'PUT', '/api/active-connection', { id })).status).toBe(200)
}

beforeAll(async () => {
  store = await createDatabase()
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
    PHAROS_STATEMENT_TIMEOUT_SECONDS: '2',
    PHAROS_POOL_SIZE: '2',
    PHAROS_POLL_OVERVIEW_SECONDS: '7',
  })
  const client = new pg.Client({ connectionString: store.url })
  await client.connect()
  try {
    await client.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
      'vera',
      await hashPassword(viewerPassword),
      'viewer',
    ])
  } finally {
    await client.end()
  }
  admin = await signIn('admin', adminPassword)
  viewer = await signIn('vera', viewerPassword)
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await store?.drop()
})

function seed(now: number): NewWorkflow[] {
  const statuses = ['SUCCESS', 'SUCCESS', 'ERROR', 'PENDING', 'ENQUEUED', 'CANCELLED']
  const rows: NewWorkflow[] = []
  for (let i = 0; i < 48; i++) {
    const status = statuses[i % 6] as string
    const createdAt = now - 3_000_000 + i * 50_000
    const queue = status === 'ENQUEUED' || i % 3 === 0 ? 'jobs' : null
    const dequeued = queue !== null && status !== 'ENQUEUED' && status !== 'CANCELLED'
    const startedAt = dequeued ? createdAt + ((i * 41) % 700) : null
    rows.push({
      id: `ov-${String(i).padStart(3, '0')}`,
      createdAt,
      status,
      name: ['alpha', 'beta'][i % 2] as string,
      queue,
      startedAt,
      completedAt:
        status === 'PENDING' || status === 'ENQUEUED'
          ? null
          : (startedAt ?? createdAt) + ((i * 613) % 4_000) + 5,
    })
  }
  rows.push(
    { id: 'ov-two-hours', createdAt: now - 2 * 3_600_000, status: 'ENQUEUED', queue: 'jobs' },
    { id: 'ov-two-days', createdAt: now - 2 * 86_400_000, status: 'SUCCESS', name: 'old' },
  )
  return rows
}

type PanelBody = {
  range: { fromMs: number; toMs: number }
  cache: string
  refreshSeconds: number
  data: Record<string, unknown>
}

describe.each([125, 132])('the overview endpoints on schema version %i', (version) => {
  let db: DbosDatabase
  const now = Date.now()

  beforeAll(async () => {
    db = await createDbosDatabase(version, { workflowTables: true })
    await db.admin((c) => insertWorkflows(c, seed(now)))
    const id = await connect(admin, `overview-${version}`, db)
    await activate(admin, id)
    await activate(viewer, id)
  }, 60_000)

  afterAll(async () => {
    await db?.drop()
  })

  async function panel(name: string, query = ''): Promise<PanelBody> {
    const reply = await call(admin, 'GET', `/api/overview/${name}${query}`)
    expect(reply.status).toBe(200)
    return reply.json as unknown as PanelBody
  }

  function sql<T extends pg.QueryResultRow>(text: string, params: unknown[]) {
    return db.admin(async (c) => (await c.query<T>(text, params)).rows)
  }

  it('is refused without a session, and open to a viewer', async () => {
    expect((await call(null, 'GET', '/api/overview/counts')).status).toBe(401)
    expect((await call(viewer, 'GET', '/api/overview/counts')).status).toBe(200)
  })

  it('opens plain counts at 24 hours and the bucketed, rate and percentile panels at 1 hour', async () => {
    const day = 86_400_000
    const hour = 3_600_000
    for (const [name, span] of [
      ['counts', day],
      ['rates', hour],
      ['queue-wait', hour],
      ['durations', hour],
    ] as const) {
      const body = await panel(name)
      expect(body.range.toMs - body.range.fromMs, name).toBe(span)
    }
    for (const name of ['counts', 'rates', 'queue-wait', 'durations']) {
      const body = await panel(name, '?range=7d')
      expect(body.range.toMs - body.range.fromMs, name).toBe(7 * day)
    }
    const custom = await panel('counts', '?range=custom&from=1000&to=2000')
    expect(custom.range).toEqual({ fromMs: 1000, toMs: 2000 })
    expect(custom.data).toEqual({
      statuses: [],
      queues: [],
      queuesTruncated: false,
      scan: { rows: 50_000, cut: false, since: null },
    })
  })

  it('shows the configured refresh interval', async () => {
    expect((await panel('counts')).refreshSeconds).toBe(7)
  })

  it('counts by status and by queue exactly as a query on the database does, in the 24 hour range', async () => {
    const body = await panel('counts')
    const { fromMs, toMs } = body.range
    const statuses = await sql<{ status: string; n: string }>(
      'select status, count(*) n from dbos.workflow_status where created_at >= $1 and created_at < $2 group by status order by status',
      [fromMs, toMs],
    )
    const queues = await sql<{ queue_name: string; n: string }>(
      'select queue_name, count(*) n from dbos.workflow_status where created_at >= $1 and created_at < $2 and queue_name is not null group by 1 order by 2 desc, 1',
      [fromMs, toMs],
    )
    expect(body.data.statuses).toEqual(
      statuses.map((r) => ({ status: r.status, count: Number(r.n) })),
    )
    expect(body.data.queues).toEqual(
      queues.map((r) => ({ queue: r.queue_name, count: Number(r.n) })),
    )
    const total = (body.data.statuses as { count: number }[]).reduce((s, r) => s + r.count, 0)
    expect(total).toBe(49)
  })

  it('buckets the rates, and the numbers add up to a query on the database', async () => {
    const body = await panel('rates')
    const { fromMs, toMs } = body.range
    const buckets = (body.data as { buckets: Record<string, number>[] }).buckets
    const [totals] = await sql<{ s: string; ok: string; bad: string }>(
      `select count(*) filter (where coalesce(started_at_epoch_ms, case when queue_name is null then created_at end) >= $1
                                      and coalesce(started_at_epoch_ms, case when queue_name is null then created_at end) < $2) s,
              count(*) filter (where status = 'SUCCESS' and completed_at >= $1 and completed_at < $2) ok,
              count(*) filter (where status = 'ERROR' and completed_at >= $1 and completed_at < $2) bad
         from dbos.workflow_status where created_at >= $1 and created_at < $2`,
      [fromMs, toMs],
    )
    const sum = (key: string) => buckets.reduce((acc, b) => acc + (b[key] ?? 0), 0)
    expect({ s: sum('started'), ok: sum('succeeded'), bad: sum('failed') }).toEqual({
      s: Number(totals?.s),
      ok: Number(totals?.ok),
      bad: Number(totals?.bad),
    })
    expect(sum('started')).toBeGreaterThan(0)
    expect(sum('failed')).toBeGreaterThan(0)
  })

  it('shows queue wait, the oldest enqueued workflow and duration percentiles that match the database', async () => {
    const wait = await panel('queue-wait', '?range=24h')
    const [expectedWait] = await sql<{ n: string; mx: string }>(
      `select count(*) n, max(started_at_epoch_ms - created_at) mx from dbos.workflow_status
        where created_at >= $1 and created_at < $2 and queue_name = 'jobs'
          and started_at_epoch_ms is not null and started_at_epoch_ms >= created_at`,
      [wait.range.fromMs, wait.range.toMs],
    )
    expect(wait.data.queues).toEqual([
      expect.objectContaining({
        queue: 'jobs',
        samples: Number(expectedWait?.n),
        maxMs: Number(expectedWait?.mx),
      }),
    ])

    for (const query of ['?range=1h', '?range=24h', '?range=7d', '']) {
      const oldest = await panel('oldest-enqueued', query)
      const [expectedOldest] = await sql<{ workflow_uuid: string }>(
        `select workflow_uuid from dbos.workflow_status
          where status = 'ENQUEUED' order by created_at, workflow_uuid limit 1`,
        [],
      )
      expect((oldest.data.oldest as { id: string }).id, query).toBe('ov-two-hours')
      expect((oldest.data.oldest as { id: string }).id, query).toBe(expectedOldest?.workflow_uuid)
    }

    const durations = await panel('durations', '?range=24h')
    const rows = await sql<{
      name: string
      n: string
      p50: string
      p95: string
      p99: string
      mx: string
    }>(
      `select name, count(*) n,
              percentile_disc(0.5) within group (order by completed_at - coalesce(started_at_epoch_ms, created_at)) p50,
              percentile_disc(0.95) within group (order by completed_at - coalesce(started_at_epoch_ms, created_at)) p95,
              percentile_disc(0.99) within group (order by completed_at - coalesce(started_at_epoch_ms, created_at)) p99,
              max(completed_at - coalesce(started_at_epoch_ms, created_at)) mx
         from dbos.workflow_status
        where created_at >= $1 and created_at < $2 and completed_at is not null
          and status in ('SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED')
        group by name order by count(*) desc, name`,
      [durations.range.fromMs, durations.range.toMs],
    )
    expect(durations.data.names).toEqual(
      rows.map((r) => ({
        name: r.name,
        samples: Number(r.n),
        p50Ms: Number(r.p50),
        p95Ms: Number(r.p95),
        p99Ms: Number(r.p99),
        maxMs: Number(r.mx),
      })),
    )
  })

  it('caches a result for 15 seconds for everyone, and the first answer always comes from the database', async () => {
    const range = '?range=custom&from=1&to=4000000000000'
    const first = await panel('counts', range)
    expect(first.cache).toBe('miss')
    await db.admin((c) =>
      insertWorkflows(c, [{ id: `late-${version}`, createdAt: now - 1_000, status: 'SUCCESS' }]),
    )
    const second = await panel('counts', range)
    expect(second.cache).toBe('hit')
    expect(second.data).toEqual(first.data)
    const asViewer = await call(viewer, 'GET', `/api/overview/counts${range}`)
    expect((asViewer.json as unknown as PanelBody).cache).toBe('hit')
    const otherRange = await panel('counts', '?range=custom&from=2&to=4000000000000')
    expect(otherRange.cache).toBe('miss')
    const total = (data: Record<string, unknown>) =>
      (data.statuses as { count: number }[]).reduce((s, r) => s + r.count, 0)
    expect(total(otherRange.data)).toBe(total(first.data) + 1)
  })

  it('refuses a bad range or an unknown panel', async () => {
    const bad = await call(admin, 'GET', '/api/overview/counts?range=3d')
    expect(bad.status).toBe(400)
    expect(bad.json.error).toBe('bad_request')
    const missing = await call(admin, 'GET', '/api/overview/nope')
    expect(missing.status).toBe(404)
    expect(missing.json.error).toBe('not_found')
  })
})

describe('two connections with different read URLs', () => {
  it("never get each other's cached result", async () => {
    const now = Date.now()
    const first = await createDbosDatabase(132, { workflowTables: true })
    const second = await createDbosDatabase(125, { workflowTables: true })
    try {
      await first.admin((c) =>
        insertWorkflows(c, [
          { id: 'a-1', createdAt: now - 1_000, name: 'only-in-first', completedAt: now - 500 },
          { id: 'a-2', createdAt: now - 2_000, name: 'only-in-first', completedAt: now - 500 },
        ]),
      )
      await second.admin((c) =>
        insertWorkflows(c, [
          { id: 'b-1', createdAt: now - 1_000, name: 'only-in-second', completedAt: now - 500 },
        ]),
      )
      const firstId = await connect(admin, 'cache-first', first)
      const secondId = await connect(admin, 'cache-second', second)
      const ask = async () =>
        (await call(admin, 'GET', '/api/overview/durations?range=24h')).json as unknown as PanelBody
      const names = (body: PanelBody) =>
        (body.data.names as { name: string; samples: number }[]).map(
          (n) => `${n.name}:${n.samples}`,
        )
      await activate(admin, firstId)
      const one = await ask()
      expect(one.cache).toBe('miss')
      expect(names(one)).toEqual(['only-in-first:2'])
      await activate(admin, secondId)
      const two = await ask()
      expect(two.cache).toBe('miss')
      expect(names(two)).toEqual(['only-in-second:1'])
      await activate(admin, firstId)
      const again = await ask()
      expect(again.cache).toBe('hit')
      expect(names(again)).toEqual(['only-in-first:2'])
    } finally {
      await first.drop()
      await second.drop()
    }
  }, 60_000)
})

describe('an overview that waits on a locked database', () => {
  it('leaves a connection for the workflow list, which still answers with the timeout, not busy', async () => {
    const db = await createDbosDatabase(132, { workflowTables: true })
    try {
      const id = await connect(admin, 'overview-starve', db)
      await activate(admin, id)
      const holder = new pg.Client({ connectionString: db.adminDatabaseUrl })
      await holder.connect()
      await holder.query('begin')
      await holder.query('lock table dbos.workflow_status in access exclusive mode')
      try {
        const now = Date.now()
        const panels = Array.from({ length: 16 }, (_, i) =>
          call(
            admin,
            'GET',
            `/api/overview/rates?range=custom&from=${now - 3_600_000 - i}&to=${now}`,
          ),
        )
        const list = await call(admin, 'GET', '/api/workflows?range=24h')
        expect(list.status).toBe(504)
        expect(list.json.error).toBe('query_timeout')
        const answers = await Promise.all(panels)
        expect(new Set(answers.map((a) => a.json.error))).toEqual(new Set(['query_timeout']))
      } finally {
        await holder.query('rollback')
        await holder.end()
      }
    } finally {
      await db.drop()
    }
  }, 120_000)
})

describe('an overview query that runs too long', () => {
  it('says so with the narrower-range message, caches nothing, and answers normally afterwards', async () => {
    const db = await createDbosDatabase(132, { workflowTables: true })
    try {
      const id = await connect(admin, 'overview-locked', db)
      await activate(admin, id)
      const holder = new pg.Client({ connectionString: db.adminDatabaseUrl })
      await holder.connect()
      await holder.query('begin')
      await holder.query('lock table dbos.workflow_status in access exclusive mode')
      try {
        const slow = await call(admin, 'GET', '/api/overview/rates')
        expect(slow.status).toBe(504)
        expect(slow.json.error).toBe('query_timeout')
        expect(String(slow.json.message)).toContain('narrower time range')
      } finally {
        await holder.query('rollback')
        await holder.end()
      }
      const after = await call(admin, 'GET', '/api/overview/rates')
      expect(after.status).toBe(200)
      expect((after.json as unknown as PanelBody).cache).toBe('miss')
    } finally {
      await db.drop()
    }
  }, 60_000)
})

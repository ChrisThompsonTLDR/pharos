import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { QueryTimeoutError, UnsupportedSchemaVersionError } from '../../src/server/dbos/errors'
import {
  overviewLimit,
  type ReadSettings,
  rateBucketCount,
  readDurations,
  readOldestEnqueued,
  readOverviewCounts,
  readQueueWait,
  readRates,
} from '../../src/server/dbos/read'
import { closeReadPools } from '../../src/server/dbos/session'
import { createDbosDatabase, type DbosDatabase, insertWorkflows, type NewWorkflow } from './dbos'

const settings: ReadSettings = { statementTimeoutMs: 10_000, poolSize: 5 }
const base = 1_800_000_000_000
const hour = 3_600_000
const range = { fromMs: base, toMs: base + hour }
const width = Math.ceil(hour / rateBucketCount)
const ample = 1_000_000
const notCut = { rows: ample, cut: false, since: null }
const failedStatuses = ['ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED']

const created: DbosDatabase[] = []

afterAll(async () => {
  await closeReadPools()
  await Promise.all(created.map((made) => made.drop()))
}, 240_000)

type Seeded = { workflows: NewWorkflow[]; inRange: NewWorkflow[] }

function seed(): Seeded {
  const statuses = ['SUCCESS', 'SUCCESS', 'ERROR', 'PENDING', 'ENQUEUED', 'CANCELLED']
  const names = ['alpha', 'beta', 'gamma']
  const inRange: NewWorkflow[] = []
  for (let i = 0; i < 60; i++) {
    const status = statuses[i % 6] as string
    const createdAt = base + i * 55_000
    const queue = status === 'ENQUEUED' ? 'q-a' : i % 4 === 0 ? 'q-a' : i % 4 === 1 ? 'q-b' : null
    const dequeued = queue !== null && status !== 'ENQUEUED' && status !== 'CANCELLED'
    const startedAt = dequeued ? createdAt + ((i * 37) % 900) : null
    const finished = status === 'SUCCESS' || status === 'ERROR' || status === 'CANCELLED'
    const completedAt = finished ? (startedAt ?? createdAt) + ((i * 911) % 5_000) + 10 : null
    inRange.push({
      id: `in-${String(i).padStart(3, '0')}`,
      createdAt,
      status,
      name: names[i % 3] as string,
      queue,
      startedAt,
      completedAt,
    })
  }
  inRange.push({
    id: 'in-failed-max',
    createdAt: base + 3_500_000,
    status: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
    name: 'alpha',
    queue: null,
    startedAt: null,
    completedAt: base + 3_500_900,
  })
  const outside: NewWorkflow[] = [
    { id: 'old-enqueued', createdAt: base - 10_000, status: 'ENQUEUED', queue: 'q-a' },
    { id: 'old-queue-b', createdAt: base - 20_000, status: 'ENQUEUED', queue: 'q-b' },
    {
      id: 'old-finished-inside',
      createdAt: base - 5_000,
      status: 'SUCCESS',
      name: 'alpha',
      queue: 'q-a',
      startedAt: base + 1_000,
      completedAt: base + 2_000,
    },
    {
      id: 'future',
      createdAt: base + hour + 1,
      status: 'ERROR',
      name: 'zeta',
      queue: 'q-zeta',
      startedAt: base + hour + 2,
      completedAt: base + hour + 3,
    },
  ]
  return { workflows: [...inRange, ...outside], inRange }
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil(p * sorted.length) - 1] as number
}

async function database(version: number, workflows: NewWorkflow[]) {
  const db = await createDbosDatabase(version, { workflowTables: true })
  created.push(db)
  const reader = await db.makeRole('read')
  await db.admin((c) => insertWorkflows(c, workflows))
  return { db, url: reader.url }
}

describe.each([125, 132])('the overview reads on schema version %i', (version) => {
  const seeded = seed()
  let url = ''
  let db: DbosDatabase

  async function ready() {
    if (url === '') {
      const made = await database(version, seeded.workflows)
      url = made.url
      db = made.db
    }
  }

  it('counts workflows by status and by queue inside the range, as a query on the database does', async () => {
    await ready()
    const counts = await readOverviewCounts(url, range, ample, settings)
    const byStatus = await db.admin(async (c) =>
      (
        await c.query<{ status: string; n: string }>(
          'select status, count(*) as n from dbos.workflow_status where created_at >= $1 and created_at < $2 group by status order by status',
          [range.fromMs, range.toMs],
        )
      ).rows.map((r) => ({ status: r.status, count: Number(r.n) })),
    )
    const byQueue = await db.admin(async (c) =>
      (
        await c.query<{ queue_name: string; n: string }>(
          `select queue_name, count(*) as n from dbos.workflow_status
            where created_at >= $1 and created_at < $2 and queue_name is not null
            group by queue_name order by count(*) desc, queue_name`,
          [range.fromMs, range.toMs],
        )
      ).rows.map((r) => ({ queue: r.queue_name, count: Number(r.n) })),
    )
    expect(counts.statuses).toEqual(byStatus)
    expect(counts.queues).toEqual(byQueue)
    expect(counts.queuesTruncated).toBe(false)
    expect(counts.statuses.reduce((sum, s) => sum + s.count, 0)).toBe(seeded.inRange.length)
    expect(counts.statuses.find((s) => s.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED')?.count).toBe(
      1,
    )
    expect(counts.queues.map((q) => q.queue)).not.toContain('q-zeta')
  })

  it('buckets started, succeeded and failed workflows by when they happened', async () => {
    await ready()
    const rates = await readRates(url, range, ample, settings)
    expect(rates.bucketMs).toBe(width)
    expect(rates.buckets).toHaveLength(rateBucketCount)
    const expected = rates.buckets.map((bucket) => ({
      ...bucket,
      started: 0,
      succeeded: 0,
      failed: 0,
    }))
    const place = (at: number | null | undefined, key: 'started' | 'succeeded' | 'failed') => {
      if (at === null || at === undefined || at < range.fromMs || at >= range.toMs) return
      const slot = expected[Math.floor((at - range.fromMs) / width)]
      if (slot === undefined) throw new Error('a bucket is missing')
      slot[key] += 1
    }
    for (const w of seeded.workflows.filter(
      (x) => x.createdAt >= range.fromMs && x.createdAt < range.toMs,
    )) {
      place(w.startedAt ?? (w.queue === null ? w.createdAt : null), 'started')
      if (w.status === 'SUCCESS') place(w.completedAt, 'succeeded')
      if (failedStatuses.includes(w.status ?? '')) place(w.completedAt, 'failed')
    }
    expect(rates.buckets).toEqual(expected)
    expect(rates.buckets.map((b) => b.startMs)).toEqual(
      rates.buckets.map((_, i) => range.fromMs + i * width),
    )
    const totals = (key: 'started' | 'succeeded' | 'failed') =>
      rates.buckets.reduce((sum, b) => sum + b[key], 0)
    const dbTotals = await db.admin(async (c) => {
      const row = (
        await c.query<{ started: string; succeeded: string; failed: string }>(
          `select count(*) filter (where coalesce(started_at_epoch_ms, case when queue_name is null then created_at end) >= $1
                                         and coalesce(started_at_epoch_ms, case when queue_name is null then created_at end) < $2) as started,
                  count(*) filter (where status = 'SUCCESS' and completed_at >= $1 and completed_at < $2) as succeeded,
                  count(*) filter (where status in ('ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED') and completed_at >= $1 and completed_at < $2) as failed
             from dbos.workflow_status where created_at >= $1 and created_at < $2`,
          [range.fromMs, range.toMs],
        )
      ).rows[0]
      return {
        started: Number(row?.started),
        succeeded: Number(row?.succeeded),
        failed: Number(row?.failed),
      }
    })
    expect({
      started: totals('started'),
      succeeded: totals('succeeded'),
      failed: totals('failed'),
    }).toEqual(dbTotals)
    expect(dbTotals.failed).toBeGreaterThan(0)
  })

  it('reports queue wait per queue from creation to start', async () => {
    await ready()
    const wait = await readQueueWait(url, range, ample, settings)
    const rows = seeded.inRange.filter(
      (w) => w.queue !== null && w.startedAt !== null && w.startedAt !== undefined,
    )
    const queues = [...new Set(rows.map((w) => w.queue as string))]
    const expected = queues.map((queue) => {
      const waits = rows
        .filter((w) => w.queue === queue)
        .map((w) => (w.startedAt as number) - w.createdAt)
      return {
        queue,
        samples: waits.length,
        p50Ms: percentile(waits, 0.5),
        p95Ms: percentile(waits, 0.95),
        maxMs: Math.max(...waits),
      }
    })
    expected.sort((a, b) => b.samples - a.samples || a.queue.localeCompare(b.queue))
    expect(wait.queues).toEqual(expected)
    expect(wait.truncated).toBe(false)
    const sql = await db.admin(
      async (c) =>
        (
          await c.query<{ queue_name: string; n: string; mx: string }>(
            `select queue_name, count(*) as n, max(started_at_epoch_ms - created_at) as mx
             from dbos.workflow_status
            where created_at >= $1 and created_at < $2 and queue_name is not null
              and started_at_epoch_ms is not null and started_at_epoch_ms >= created_at
            group by queue_name`,
            [range.fromMs, range.toMs],
          )
        ).rows,
    )
    for (const row of sql) {
      const shown = wait.queues.find((q) => q.queue === row.queue_name)
      expect(shown?.samples).toBe(Number(row.n))
      expect(shown?.maxMs).toBe(Number(row.mx))
    }
  })

  it('finds the oldest enqueued workflow whatever its age, and none when nothing is enqueued', async () => {
    await ready()
    const oldest = await readOldestEnqueued(url, settings)
    const expected = await db.admin(
      async (c) =>
        (
          await c.query<{
            workflow_uuid: string
            name: string
            queue_name: string
            created_at: string
          }>(
            `select workflow_uuid, name, queue_name, created_at from dbos.workflow_status
            where status = 'ENQUEUED'
            order by created_at, workflow_uuid limit 1`,
          )
        ).rows[0],
    )
    expect(oldest).toEqual({
      id: expected?.workflow_uuid,
      name: expected?.name,
      queue: expected?.queue_name,
      createdAt: Number(expected?.created_at),
    })
    expect(oldest?.id).toBe('old-queue-b')
    const empty = await database(version, [{ id: 'done', createdAt: base, status: 'SUCCESS' }])
    expect(await readOldestEnqueued(empty.url, settings)).toBeNull()
  })

  it('computes duration percentiles by workflow name from the workflows that finished', async () => {
    await ready()
    const durations = await readDurations(url, range, ample, settings)
    const finished = seeded.inRange.filter(
      (w) =>
        ['SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(w.status ?? '') &&
        w.completedAt !== null &&
        w.completedAt !== undefined,
    )
    const names = [...new Set(finished.map((w) => w.name as string))]
    const expected = names.map((name) => {
      const own = finished
        .filter((w) => w.name === name)
        .map((w) => (w.completedAt as number) - ((w.startedAt ?? w.createdAt) as number))
      return {
        name,
        samples: own.length,
        p50Ms: percentile(own, 0.5),
        p95Ms: percentile(own, 0.95),
        p99Ms: percentile(own, 0.99),
        maxMs: Math.max(...own),
      }
    })
    expected.sort((a, b) => b.samples - a.samples || a.name.localeCompare(b.name))
    expect(durations.names).toEqual(expected)
    expect(durations.truncated).toBe(false)
    const sql = await db.admin(
      async (c) =>
        (
          await c.query<{ name: string; p95: string; n: string }>(
            `select name, count(*) as n,
                  percentile_disc(0.95) within group (order by completed_at - coalesce(started_at_epoch_ms, created_at)) as p95
             from dbos.workflow_status
            where created_at >= $1 and created_at < $2 and completed_at is not null
              and status in ('SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED')
            group by name`,
            [range.fromMs, range.toMs],
          )
        ).rows,
    )
    for (const row of sql) {
      const shown = durations.names.find((n) => n.name === row.name)
      expect(shown?.samples).toBe(Number(row.n))
      expect(shown?.p95Ms).toBe(Number(row.p95))
    }
  })

  it('answers an empty range with empty results, not an error', async () => {
    await ready()
    const empty = { fromMs: 5_000, toMs: 6_000 }
    expect(await readOverviewCounts(url, empty, ample, settings)).toEqual({
      statuses: [],
      queues: [],
      queuesTruncated: false,
      scan: notCut,
    })
    const rates = await readRates(url, empty, ample, settings)
    expect(rates.buckets.every((b) => b.started + b.succeeded + b.failed === 0)).toBe(true)
    expect(await readQueueWait(url, empty, ample, settings)).toEqual({
      queues: [],
      truncated: false,
      scan: notCut,
    })
    expect(await readDurations(url, empty, ample, settings)).toEqual({
      names: [],
      truncated: false,
      scan: notCut,
    })
  })
})

describe.each([125, 132])(
  'the overview reads bounded to the newest rows on schema %i',
  (version) => {
    const rows: NewWorkflow[] = Array.from({ length: 40 }, (_, i) => ({
      id: `b-${String(i).padStart(2, '0')}`,
      createdAt: base + i * 1_000,
      status: i % 4 === 0 ? 'ERROR' : 'SUCCESS',
      name: i < 20 ? 'old-name' : 'new-name',
      queue: i % 2 === 0 ? 'q-a' : null,
      startedAt: i % 2 === 0 ? base + i * 1_000 + 100 : null,
      completedAt: base + i * 1_000 + 500,
    }))
    const bound = 10
    const oldestInside = base + 30 * 1_000
    let url = ''

    async function ready() {
      if (url === '') {
        url = (await database(version, rows)).url
      }
      return url
    }

    it('reads only the newest rows of the range and says where the bound reaches back to', async () => {
      const counts = await readOverviewCounts(await ready(), range, bound, settings)
      expect(counts.statuses.reduce((sum, s) => sum + s.count, 0)).toBe(bound)
      expect(counts.scan).toEqual({ rows: bound, cut: true, since: oldestInside })
      const durations = await readDurations(url, range, bound, settings)
      expect(durations.names).toEqual([
        expect.objectContaining({ name: 'new-name', samples: bound }),
      ])
      expect(durations.scan).toEqual({ rows: bound, cut: true, since: oldestInside })
      const wait = await readQueueWait(url, range, bound, settings)
      expect(wait.queues).toEqual([expect.objectContaining({ queue: 'q-a', samples: bound / 2 })])
      expect(wait.scan.cut).toBe(true)
      const rates = await readRates(url, range, bound, settings)
      expect(rates.buckets.reduce((sum, b) => sum + b.succeeded + b.failed, 0)).toBe(bound)
      expect(rates.scan).toEqual({ rows: bound, cut: true, since: oldestInside })
    })

    it('marks the rate buckets the read never reached, and the bucket it stopped in', async () => {
      const spread = await database(
        version,
        Array.from({ length: 60 }, (_, i) => ({
          id: `r-${String(i).padStart(2, '0')}`,
          createdAt: base + i * 55_000,
          status: 'SUCCESS',
          completedAt: base + i * 55_000 + 100,
        })),
      )
      const rates = await readRates(spread.url, range, 20, settings)
      const since = base + 40 * 55_000
      expect(rates.scan).toEqual({ rows: 20, cut: true, since })
      const first = Math.floor((since - base) / width)
      expect(rates.buckets.map((b) => b.coverage)).toEqual(
        rates.buckets.map((_, i) => (i < first ? 'not-read' : i === first ? 'partial' : 'read')),
      )
      expect(rates.buckets.slice(0, first).every((b) => b.succeeded === 0)).toBe(true)
      const whole = await readRates(spread.url, range, 60, settings)
      expect(whole.buckets.every((b) => b.coverage === 'read')).toBe(true)
    })

    it('is exact and reports no cut when the range holds the bound or fewer rows', async () => {
      const counts = await readOverviewCounts(await ready(), range, rows.length, settings)
      expect(counts.statuses.reduce((sum, s) => sum + s.count, 0)).toBe(rows.length)
      expect(counts.scan).toEqual({ rows: rows.length, cut: false, since: null })
      const durations = await readDurations(url, range, rows.length, settings)
      expect(durations.scan).toEqual({ rows: rows.length, cut: false, since: null })
      expect((await readRates(url, range, rows.length, settings)).scan.cut).toBe(false)
      expect((await readQueueWait(url, range, rows.length, settings)).scan.cut).toBe(false)
    })

    it('refuses a bound that is not a positive whole number', async () => {
      await expect(readOverviewCounts(await ready(), range, 0, settings)).rejects.toThrow(
        RangeError,
      )
      await expect(readDurations(url, range, 1.5, settings)).rejects.toThrow(RangeError)
    })
  },
)

describe('the overview reads at their limits', () => {
  it('marks a list cut at the limit as truncated and never shows more than the limit', async () => {
    const workflows: NewWorkflow[] = Array.from({ length: overviewLimit + 3 }, (_, i) => ({
      id: `n-${i}`,
      createdAt: base + i,
      status: 'SUCCESS',
      name: `name-${String(i).padStart(3, '0')}`,
      queue: `queue-${String(i).padStart(3, '0')}`,
      startedAt: base + i,
      completedAt: base + i + 5,
    }))
    const { url } = await database(132, workflows)
    const counts = await readOverviewCounts(url, range, ample, settings)
    expect(counts.queues).toHaveLength(overviewLimit)
    expect(counts.queuesTruncated).toBe(true)
    const wait = await readQueueWait(url, range, ample, settings)
    expect(wait.queues).toHaveLength(overviewLimit)
    expect(wait.truncated).toBe(true)
    const durations = await readDurations(url, range, ample, settings)
    expect(durations.names).toHaveLength(overviewLimit)
    expect(durations.truncated).toBe(true)
  })

  it('counts a non-queued workflow as started when it was created, because DBOS stamps a start time only when a queued workflow is dequeued', async () => {
    const { url } = await database(132, [
      { id: 'direct', createdAt: base + 1_000, status: 'SUCCESS', completedAt: base + 1_400 },
      { id: 'direct-pending', createdAt: base + 2_000, status: 'PENDING' },
      {
        id: 'dequeued',
        createdAt: base + 3_000,
        status: 'SUCCESS',
        queue: 'q-a',
        startedAt: base + 3_500,
        completedAt: base + 3_900,
      },
      { id: 'still-queued', createdAt: base + 4_000, status: 'ENQUEUED', queue: 'q-a' },
      {
        id: 'cancelled-queued',
        createdAt: base + 5_000,
        status: 'CANCELLED',
        queue: 'q-a',
        completedAt: base + 5_100,
      },
    ])
    const rates = await readRates(url, range, ample, settings)
    const sum = (key: 'started' | 'succeeded' | 'failed') =>
      rates.buckets.reduce((total, bucket) => total + bucket[key], 0)
    expect(sum('started')).toBe(3)
    expect(sum('succeeded')).toBe(2)
    expect(sum('failed')).toBe(0)
    const durations = await readDurations(url, range, ample, settings)
    expect(durations.names).toEqual([
      expect.objectContaining({ name: 'checkout', samples: 2, maxMs: 400 }),
    ])
  })

  it('refuses a database outside the supported schema versions', async () => {
    const { url } = await database(124, [])
    await expect(readOverviewCounts(url, range, ample, settings)).rejects.toBeInstanceOf(
      UnsupportedSchemaVersionError,
    )
  })

  it('reports a query that runs past the statement timeout', async () => {
    const { db, url } = await database(132, [])
    const lock = new pg.Client({ connectionString: db.adminDatabaseUrl })
    await lock.connect()
    await lock.query('begin')
    await lock.query('lock table dbos.workflow_status in access exclusive mode')
    try {
      await expect(
        readRates(url, range, ample, { statementTimeoutMs: 500, poolSize: 5 }),
      ).rejects.toBeInstanceOf(QueryTimeoutError)
    } finally {
      await lock.query('rollback')
      await lock.end()
    }
  })
})

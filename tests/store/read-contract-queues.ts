import { createHash } from 'node:crypto'
import { expect } from 'vitest'
import type { QueueSummary } from '../../src/server/dbos/queueSummary'
import type { Check, Ctx } from './read-contract-context'
import {
  exactRows,
  exactStart,
  extraQueues,
  type Fixture,
  overRows,
  overStart,
  type SeedQueue,
  type SeedWorkflow,
  wideRows,
  wideStart,
} from './read-contract-data'

const firstScheduleActionSchema = 126
const sampleSize = 5_000
const defaultQueueCap = 1_000

function depthOf(f: Fixture): Map<string, { enqueued: number; pending: number }> {
  const depth = new Map<string, { enqueued: number; pending: number }>()
  for (const w of f.workflows) {
    if (w.queue !== null && (w.status === 'ENQUEUED' || w.status === 'PENDING')) {
      const own = depth.get(w.queue) ?? { enqueued: 0, pending: 0 }
      if (w.status === 'ENQUEUED') {
        own.enqueued += 1
      } else {
        own.pending += 1
      }
      depth.set(w.queue, own)
    }
  }
  return depth
}

function activeTotal(f: Fixture): number {
  return [...depthOf(f).values()].reduce((sum, d) => sum + d.enqueued + d.pending, 0)
}

function registeredSummary(q: SeedQueue, f: Fixture): QueueSummary {
  const depth = depthOf(f).get(q.name) ?? { enqueued: 0, pending: 0 }
  return {
    name: q.name,
    registered: true,
    unverified: false,
    application: q.application,
    concurrency: q.concurrency,
    workerConcurrency: q.workerConcurrency,
    pollingIntervalSec: q.pollingIntervalSec,
    rateLimit: q.rateLimit,
    partitioned: q.partitionConcurrency !== null || q.partitionRateLimit !== null,
    partitionConcurrency: q.partitionConcurrency,
    partitionWorkerConcurrency: q.partitionWorkerConcurrency,
    partitionRateLimit: q.partitionRateLimit,
    enqueued: depth.enqueued,
    pending: depth.pending,
  }
}

function defaultQueue(name: string): SeedQueue {
  return {
    name,
    concurrency: null,
    workerConcurrency: null,
    rateLimit: null,
    partitionConcurrency: null,
    partitionWorkerConcurrency: null,
    partitionRateLimit: null,
    pollingIntervalSec: 1,
    application: null,
  }
}

function unregisteredSummary(name: string, unverified: boolean, f: Fixture): QueueSummary {
  const depth = depthOf(f).get(name) ?? { enqueued: 0, pending: 0 }
  return {
    ...registeredSummary(defaultQueue(name), f),
    registered: false,
    unverified,
    pollingIntervalSec: null,
    enqueued: depth.enqueued,
    pending: depth.pending,
  }
}

function byName(queues: readonly QueueSummary[]): Map<string, QueueSummary> {
  return new Map(queues.map((q) => [q.name, q]))
}

function languagesOf(f: Fixture) {
  const rows: { created: number; app: string | null; serialization: string | null }[] =
    f.workflows.map((w: SeedWorkflow) => ({
      created: w.createdAt,
      app: w.application,
      serialization: w.serialization,
    }))
  for (let i = 0; i < wideRows; i += 1) {
    rows.push({ created: wideStart + i, app: null, serialization: 'portable_json' })
  }
  for (let i = 0; i < exactRows; i += 1) {
    rows.push({ created: exactStart + i, app: 'bulkapp', serialization: 'portable_json' })
  }
  for (let i = 0; i < overRows; i += 1) {
    rows.push({ created: overStart + i, app: 'bulkapp', serialization: 'portable_json' })
  }
  const sample = rows.sort((a, b) => b.created - a.created).slice(0, sampleSize)
  const grouped = new Map<string, { name: string; typescript: number; python: number }>()
  for (const row of sample) {
    if (row.app === null) {
      continue
    }
    const own = grouped.get(row.app) ?? { name: row.app, typescript: 0, python: 0 }
    own.typescript += row.serialization === 'js_superjson' ? 1 : 0
    own.python += row.serialization === 'py_pickle' ? 1 : 0
    grouped.set(row.app, own)
  }
  return grouped
}

export const queueChecks: Check[] = [
  {
    key: 'readQueues',
    name: 'readQueues lists the registered queues with their stored settings and live depth, and keeps them for a queue beyond a small first page',
    covers: [
      'queues.list',
      'queues.depth',
      'queues.settings-beyond-page',
      'queues.unverified',
      'queues.caps',
    ],
    run: async (ctx: Ctx) => {
      const { f } = ctx
      const [audit, payments, shipping] = f.queueRows as [SeedQueue, SeedQueue, SeedQueue]
      expect(extraQueues + f.queues.length).toBeGreaterThan(defaultQueueCap)

      const full = await ctx.read.readQueues(ctx.url, ctx.settings)
      expect(full.schemaVersion).toBe(ctx.version)
      expect(full.capped).toBe(true)
      expect(full.depthCapped).toBe(false)
      const names = full.queues.map((q) => q.name)
      expect(names).toHaveLength(defaultQueueCap + 1)
      expect(names.slice(0, 3)).toEqual(['audit', 'payments', 'shipping'])
      expect(names.at(-1)).toBe('zz-unserved')
      expect(names).toContain('zq0997')
      expect(names).not.toContain('zq0998')
      const all = byName(full.queues)
      expect(all.get('audit')).toEqual(registeredSummary(audit, f))
      expect(all.get('payments')).toEqual(registeredSummary(payments, f))
      expect(all.get('shipping')).toEqual(registeredSummary(shipping, f))
      expect(all.get('zq0001')).toEqual(registeredSummary(defaultQueue('zq0001'), f))
      expect(all.get('zz-unserved')).toEqual(unregisteredSummary('zz-unserved', false, f))
      expect(all.get('payments')?.enqueued).toBe(1)
      expect(all.get('shipping')).toMatchObject({ enqueued: 1, pending: 1, partitioned: true })
      expect(all.get('zz-unserved')).toMatchObject({ enqueued: 2, registered: false })

      const small = await ctx.read.readQueues(ctx.url, ctx.settings, {
        queues: 2,
        depthScan: 1_000,
      })
      expect(small.capped).toBe(true)
      expect(small.queues.map((q) => q.name)).toEqual([
        'audit',
        'payments',
        'shipping',
        'zz-unserved',
      ])
      const kept = byName(small.queues)
      expect(kept.get('shipping')).toEqual(registeredSummary(shipping, f))
      expect(kept.get('zz-unserved')).toEqual(unregisteredSummary('zz-unserved', false, f))

      const tiny = await ctx.read.readQueues(ctx.url, ctx.settings, { queues: 1, depthScan: 1_000 })
      expect(tiny.capped).toBe(true)
      const names1 = byName(tiny.queues)
      expect([...names1.keys()]).toEqual(['audit', 'payments', 'shipping', 'zz-unserved'])
      expect(names1.get('payments')).toEqual(registeredSummary(payments, f))
      expect(names1.get('shipping')).toEqual(unregisteredSummary('shipping', true, f))
      expect(names1.get('zz-unserved')).toEqual(unregisteredSummary('zz-unserved', true, f))
      expect(names1.get('shipping')?.registered).toBe(false)

      const total = activeTotal(f)
      const sumOf = (list: { queues: QueueSummary[] }) =>
        list.queues.reduce((sum, q) => sum + q.enqueued + q.pending, 0)
      const exact = await ctx.read.readQueues(ctx.url, ctx.settings, {
        queues: defaultQueueCap,
        depthScan: total,
      })
      expect(exact.depthCapped).toBe(false)
      expect(sumOf(exact)).toBe(total)
      const over = await ctx.read.readQueues(ctx.url, ctx.settings, {
        queues: defaultQueueCap,
        depthScan: total - 1,
      })
      expect(over.depthCapped).toBe(true)
      expect(sumOf(over)).toBe(total)
      const cut = await ctx.read.readQueues(ctx.url, ctx.settings, {
        queues: defaultQueueCap,
        depthScan: 2,
      })
      expect(cut.depthCapped).toBe(true)
      expect(sumOf(cut)).toBe(3)

      await expect(
        ctx.read.readQueues(ctx.url, ctx.settings, { queues: defaultQueueCap, depthScan: 0 }),
      ).rejects.toBeInstanceOf(RangeError)
      await expect(
        ctx.read.readQueues(ctx.url, ctx.settings, { queues: 0, depthScan: 10 }),
      ).rejects.toBeInstanceOf(RangeError)
    },
  },
  {
    key: 'readQueueWaiting',
    name: 'readQueueWaiting counts the enqueued and pending workflows of one queue, with its registration, up to a cap',
    covers: ['queues.waiting', 'queues.waiting-cap'],
    run: async (ctx: Ctx) => {
      const { f } = ctx
      const [, payments, shipping] = f.queueRows as [SeedQueue, SeedQueue, SeedQueue]
      const waiting = (name: string, cap?: number) =>
        ctx.read.readQueueWaiting(ctx.url, name, ctx.settings, cap)
      expect(await waiting('shipping')).toEqual({
        schemaVersion: ctx.version,
        registered: true,
        application: shipping.application,
        enqueued: 1,
        pending: 1,
        capped: false,
      })
      expect(await waiting('payments')).toEqual({
        schemaVersion: ctx.version,
        registered: true,
        application: payments.application,
        enqueued: 1,
        pending: 0,
        capped: false,
      })
      expect(await waiting('zz-unserved')).toEqual({
        schemaVersion: ctx.version,
        registered: false,
        application: null,
        enqueued: 2,
        pending: 0,
        capped: false,
      })
      expect(await waiting('no-such-queue')).toEqual({
        schemaVersion: ctx.version,
        registered: false,
        application: null,
        enqueued: 0,
        pending: 0,
        capped: false,
      })
      expect(await waiting('shipping', 2)).toMatchObject({ enqueued: 1, pending: 1, capped: false })
      expect(await waiting('shipping', 1)).toMatchObject({ capped: true })
      await expect(waiting('shipping', 0)).rejects.toBeInstanceOf(RangeError)
    },
  },
  {
    key: 'readScheduleActionContext',
    name: 'readScheduleActionContext reads one schedule with its digest and the languages of its application, from schema 126',
    covers: ['schedules.action-context', 'schedules.application-languages'],
    run: async (ctx: Ctx) => {
      const { f } = ctx
      const [first] = f.schedules
      const target = first as (typeof f.schedules)[number]
      const read = (need: Parameters<typeof ctx.read.readScheduleActionContext>[2]) =>
        ctx.read.readScheduleActionContext(ctx.url, ctx.settings, need)

      if (ctx.version < firstScheduleActionSchema) {
        for (const applications of ['all', 'owner', 'none'] as const) {
          expect(await read({ name: target.name, applications })).toEqual({
            schemaVersion: ctx.version,
            schedule: null,
            digest: null,
            applications: [],
          })
        }
        return
      }

      const summary = {
        name: target.name,
        workflow: target.workflow,
        cron: target.cron,
        status: target.status,
        queue: target.queue,
        application: target.application,
        timezone: target.timezone,
        automaticBackfill: target.automaticBackfill,
        lastFiredAt: null,
        context: { format: target.format, bytes: Buffer.byteLength(target.context) },
      }
      const none = await read({ name: target.name, applications: 'none' })
      expect(none).toEqual({
        schemaVersion: ctx.version,
        schedule: summary,
        digest: createHash('md5').update(target.context).digest('hex'),
        applications: [],
      })
      const languages = languagesOf(f)
      const owner = await read({ name: target.name, applications: 'owner' })
      expect(owner.applications).toEqual([languages.get('shop')])
      expect(languages.get('shop')).toMatchObject({ typescript: 1, python: 1 })
      const all = await read({ name: null, applications: 'all' })
      expect(all.schedule).toBeNull()
      expect(all.digest).toBeNull()
      expect(new Map(all.applications.map((a) => [a.name, a]))).toEqual(languages)
      expect(languages.has('bulkapp')).toBe(true)
      const unowned = await read({ name: `${f.p}-zsched00001`, applications: 'owner' })
      expect(unowned.schedule?.application).toBeNull()
      expect(unowned.applications).toEqual([])
      const missing = await read({ name: `${f.p}-no-such-schedule`, applications: 'owner' })
      expect(missing.schedule).toBeNull()
      expect(missing.digest).toBeNull()
      expect(missing.applications).toEqual([])
    },
  },
]

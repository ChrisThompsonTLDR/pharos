import pg from 'pg'
import { expect } from 'vitest'
import { checkConnection } from '../../src/server/dbos/check'
import { InvalidStoredDataError } from '../../src/server/dbos/errors'
import { type FilterField, filterFields, type WorkflowFilters } from '../../src/server/dbos/filters'
import { gateConnection } from '../../src/server/dbos/gate'
import type { CatalogCoverage } from '../../src/server/dbos/indexRecipes'
import { allTime } from '../../src/server/dbos/range'
import type { FoundWorkflow, StepBar, WorkflowSummary } from '../../src/server/dbos/read'
import { contractReadFor } from './dbos'
import { communicationChecks } from './read-contract-communication'
import { type Check, type Ctx, facetOf, same } from './read-contract-context'
import {
  base,
  bigParentChildren,
  bulkId,
  bulkQueues,
  chainLength,
  communicationRows,
  coreRange,
  exactRange,
  exactRows,
  exactStart,
  extraQueues,
  extraSchedules,
  type Fixture,
  inlineLimit,
  loadCeiling,
  overRange,
  overRows,
  type SeedStep,
  type SeedWorkflow,
  stepsCapped,
  stepsPaged,
  wideRange,
  wideRows,
} from './read-contract-data'
import { queueChecks } from './read-contract-queues'
import { searchChecks } from './read-contract-search'

export type { Check, Ctx }

const forkQueuesSince = 126
const queueCap = 500
const executorScanCap = 10_000

function inRange(w: SeedWorkflow, range: { fromMs: number; toMs: number }): boolean {
  return w.createdAt >= range.fromMs && w.createdAt < range.toMs
}

function newestFirst(a: SeedWorkflow, b: SeedWorkflow): number {
  return b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1)
}

function inCore(f: Fixture): SeedWorkflow[] {
  return f.workflows.filter((w) => inRange(w, coreRange)).sort(newestFirst)
}

const fieldOf: Record<FilterField, (w: SeedWorkflow) => string | null> = {
  status: (w) => w.status,
  queue: (w) => w.queue,
  name: (w) => w.name,
  applicationVersion: (w) => w.version,
  executor: (w) => w.executor,
  user: (w) => w.user,
  application: (w) => w.application,
}

function matching(
  rows: readonly SeedWorkflow[],
  filters: WorkflowFilters,
  skip: FilterField | null = null,
): SeedWorkflow[] {
  return rows.filter((w) =>
    filterFields.every((field) => {
      const chosen = filters[field]
      if (field === skip || chosen === undefined || chosen.length === 0) {
        return true
      }
      return chosen.includes(fieldOf[field](w))
    }),
  )
}

function counts<K extends string | null>(values: Iterable<K>): Map<K, number> {
  const grouped = new Map<K, number>()
  for (const value of values) {
    grouped.set(value, (grouped.get(value) ?? 0) + 1)
  }
  return grouped
}

function sortedEntries<K>(map: Map<K, number>): [K, number][] {
  return [...map].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
}

function idsOf(page: { workflows: { id: string }[] }): string[] {
  return page.workflows.map((w) => w.id)
}

function expectSummary(actual: WorkflowSummary, seed: SeedWorkflow): void {
  expect({
    id: actual.id,
    status: actual.status,
    name: actual.name,
    queue: actual.queue,
    executorId: actual.executorId,
    applicationVersion: actual.applicationVersion,
    applicationName: actual.applicationName,
    createdAt: actual.createdAt,
    startedAt: actual.startedAt,
    completedAt: actual.completedAt,
    recoveryAttempts: actual.recoveryAttempts,
  }).toEqual({
    id: seed.id,
    status: seed.status,
    name: seed.name,
    queue: seed.queue,
    executorId: seed.executor,
    applicationVersion: seed.version,
    applicationName: seed.application,
    createdAt: seed.createdAt,
    startedAt: seed.startedAt,
    completedAt: seed.completedAt,
    recoveryAttempts: seed.recoveryAttempts,
  })
}

function barsFor(steps: readonly SeedStep[]): StepBar[] {
  return [...steps]
    .sort((a, b) => a.number - b.number)
    .map((s) => ({
      state: s.error !== null ? 'failed' : s.completedAt === null ? 'running' : 'completed',
      durationMs: s.startedAt !== null && s.completedAt !== null ? s.completedAt - s.startedAt : 0,
      steps: 1,
    }))
}

function discrete(sorted: readonly number[], fraction: number): number {
  const picked = sorted[Math.ceil(fraction * sorted.length) - 1]
  if (picked === undefined) {
    throw new Error('a percentile was asked of an empty sample')
  }
  return picked
}

function bytes(text: string): number {
  return Buffer.byteLength(text)
}

function expectFound(related: unknown, seed: SeedWorkflow): void {
  expect(related as FoundWorkflow).toEqual({
    id: seed.id,
    found: true,
    name: seed.name,
    status: seed.status,
    createdAt: seed.createdAt,
  })
}

function seedOf(f: Fixture, suffix: string): SeedWorkflow {
  const found = f.workflows.find((w) => w.id === f.id(suffix))
  if (found === undefined) {
    throw new Error(`the fixture has no workflow ${suffix}`)
  }
  return found
}

const filterCases: WorkflowFilters[] = [
  { status: ['SUCCESS'] },
  { status: ['ERROR', 'CANCELLED'] },
  { queue: ['payments'] },
  { queue: [null] },
  { name: ['checkout'] },
  { applicationVersion: ['v2'] },
  { executor: ['exec-2'] },
  { executor: [null] },
  { user: ['alice'] },
  { user: [null, 'bob'] },
  { application: ['billing'] },
  { status: ['SUCCESS'], queue: ['payments'], executor: ['exec-2'] },
]

function groupExecutors(rows: readonly SeedWorkflow[]) {
  const grouped = new Map<string, { last: number; active: number }>()
  for (const w of rows) {
    const key = JSON.stringify([w.executor, w.application, w.version])
    const own = grouped.get(key) ?? { last: 0, active: 0 }
    own.last = Math.max(own.last, w.updatedAt)
    own.active += w.status === 'PENDING' ? 1 : 0
    grouped.set(key, own)
  }
  return grouped
}

function viewGroups(view: {
  executors: {
    executorId: string
    applicationName: string | null
    applicationVersion: string | null
    lastActivityMs: number
    activeWorkflows: number
  }[]
}) {
  return new Map(
    view.executors.map((e) => [
      JSON.stringify([e.executorId, e.applicationName, e.applicationVersion]),
      { last: e.lastActivityMs, active: e.activeWorkflows },
    ]),
  )
}

const executorStatuses = ['PENDING', 'SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED']

function recentExecutors(f: Fixture, since: number): SeedWorkflow[] {
  return f.workflows.filter(
    (w) =>
      w.executor !== null &&
      executorStatuses.includes(w.status) &&
      (w.createdAt >= since || (w.startedAt !== null && w.startedAt >= since)),
  )
}

const coreChecks: Check[] = [
  {
    key: 'tables',
    name: 'every contract table can be read, and holds the seeded rows',
    covers: ['grants.every-contract-table'],
    run: async (ctx) => {
      const client = new pg.Client({ connectionString: ctx.url })
      await client.connect()
      try {
        const expected: Record<string, number> = {
          ...communicationRows(ctx.f.comm),
          workflow_status: ctx.f.workflows.length + overRows + exactRows + wideRows,
        }
        for (const table of contractReadFor(ctx.version)) {
          const result = await client.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM dbos.${table}`,
          )
          if (expected[table] !== undefined) {
            expect(result.rows[0]?.n, table).toBe(expected[table])
          }
        }
      } finally {
        await client.end()
      }
    },
  },
  {
    key: 'gate',
    name: 'the schema gate and the connection check accept the version and both roles',
    covers: ['gate.version-and-roles'],
    run: async (ctx) => {
      expect(await gateConnection(ctx.url)).toEqual({ state: 'ok', schemaVersion: ctx.version })
      const report = await checkConnection({ readUrl: ctx.url, writeUrl: ctx.writeUrl })
      const failures = report.failures.map((f) =>
        `${f.name} ${f.object ?? ''} ${f.privilege ?? ''}`.trim(),
      )
      if (failures.length > 0) {
        throw new Error(`the connection check failed: ${failures.join('; ')}`)
      }
      expect(report.ok).toBe(true)
      expect(report.schemaVersion).toBe(ctx.version)
    },
  },
  {
    key: 'listWorkflows',
    name: 'listWorkflows pages newest first with every field, filters and step bars',
    covers: [
      'list.newest-first',
      'list.keyset-paging',
      'list.filters',
      'list.step-bars',
      'list.all-time',
      'list.page-size-cap',
    ],
    run: async (ctx) => {
      const r = ctx.read
      const expected = inCore(ctx.f)
      const first = await r.listWorkflows(
        ctx.url,
        { range: coreRange, after: null, limit: 200 },
        ctx.settings,
      )
      expect(idsOf(first)).toEqual(expected.slice(0, 200).map((w) => w.id))
      for (const [i, shown] of first.workflows.entries()) {
        expectSummary(shown, expected[i] as SeedWorkflow)
      }
      const last = first.workflows.at(-1)
      expect(first.next).toEqual(
        expected.length > 200 && last !== undefined
          ? { createdAt: last.createdAt, workflowId: last.id }
          : null,
      )
      if (first.next !== null) {
        const second = await r.listWorkflows(
          ctx.url,
          { range: coreRange, after: first.next, limit: 200 },
          ctx.settings,
        )
        expect(idsOf(second)).toEqual(expected.slice(200, 400).map((w) => w.id))
      }

      const withSteps = ['checkout', 'refund', 'ship', 'orchestrate']
      const stepped = await r.listWorkflows(
        ctx.url,
        { range: coreRange, after: null, limit: 200, filters: { name: withSteps } },
        ctx.settings,
      )
      const generated = new Set([ctx.f.id('steps-paged'), ctx.f.id('steps-capped')])
      let barsChecked = 0
      for (const shown of stepped.workflows) {
        if (generated.has(shown.id)) {
          continue
        }
        expect(shown.bars, shown.id).toEqual(
          barsFor(ctx.f.steps.filter((s) => s.workflowId === shown.id)),
        )
        barsChecked += shown.bars.length > 0 ? 1 : 0
      }
      expect(barsChecked).toBe(4)

      for (const filters of filterCases) {
        const wanted = matching(expected, filters)
        expect(wanted.length, JSON.stringify(filters)).toBeGreaterThan(0)
        const page = await r.listWorkflows(
          ctx.url,
          { range: coreRange, after: null, limit: 200, filters },
          ctx.settings,
        )
        expect(idsOf(page), JSON.stringify(filters)).toEqual(wanted.slice(0, 200).map((w) => w.id))
      }

      const all = await r.listWorkflows(
        ctx.url,
        { range: allTime, after: null, limit: 200 },
        ctx.settings,
      )
      expect(idsOf(all)).toEqual(
        [...ctx.f.workflows]
          .sort(newestFirst)
          .slice(0, 200)
          .map((w) => w.id),
      )

      await expect(
        r.listWorkflows(ctx.url, { range: coreRange, after: null, limit: 201 }, ctx.settings),
      ).rejects.toBeInstanceOf(RangeError)
      await expect(
        r.listWorkflows(ctx.url, { range: coreRange, after: null, limit: 0 }, ctx.settings),
      ).rejects.toBeInstanceOf(RangeError)
    },
  },
  {
    key: 'readWorkflowList',
    name: 'readWorkflowList returns a page with its capped total in one transaction',
    covers: ['list.total'],
    run: async (ctx) => {
      const expected = inCore(ctx.f)
      const combined = await ctx.read.readWorkflowList(
        ctx.url,
        { range: coreRange, after: null, limit: 5, totalRange: coreRange },
        ctx.settings,
      )
      expect(combined.total).toEqual({ count: expected.length, capped: false })
      expect(idsOf(combined)).toEqual(expected.slice(0, 5).map((w) => w.id))
      const without = await ctx.read.readWorkflowList(
        ctx.url,
        { range: coreRange, after: null, limit: 5, totalRange: null },
        ctx.settings,
      )
      expect(without.total).toBeNull()
    },
  },
  {
    key: 'walk',
    name: 'keyset paging walks every row of a range past the count cap exactly once',
    covers: ['list.keyset-walk'],
    heavy: true,
    run: async (ctx) => {
      const seen: string[] = []
      let after = null as { createdAt: number; workflowId: string } | null
      do {
        const page = await ctx.read.listWorkflows(
          ctx.url,
          { range: overRange, after, limit: 200 },
          ctx.settings,
        )
        seen.push(...idsOf(page))
        after = page.next
      } while (after !== null)
      expect(seen).toHaveLength(overRows)
      const wanted = Array.from({ length: overRows }, (_, k) =>
        bulkId(ctx.f, 'bo', overRows - 1 - k),
      )
      expect(seen.every((id, k) => id === wanted[k])).toBe(true)
    },
  },
  {
    key: 'countWorkflows',
    name: 'countWorkflows equals the seeded rows under every filter and stops at 10,000',
    covers: ['count.filters', 'count.cap'],
    run: async (ctx) => {
      const core = inCore(ctx.f)
      expect(await ctx.read.countWorkflows(ctx.url, coreRange, ctx.settings)).toEqual({
        count: core.length,
        capped: false,
      })
      for (const filters of filterCases) {
        expect(
          await ctx.read.countWorkflows(ctx.url, coreRange, ctx.settings, filters),
          JSON.stringify(filters),
        ).toEqual({ count: matching(core, filters).length, capped: false })
      }
      expect(await ctx.read.countWorkflows(ctx.url, overRange, ctx.settings)).toEqual({
        count: 10_000,
        capped: true,
      })
      expect(await ctx.read.countWorkflows(ctx.url, exactRange, ctx.settings)).toEqual({
        count: 10_000,
        capped: false,
      })
    },
  },
  {
    key: 'readFacets',
    name: 'readFacets counts every value inside the range and the other filters, and respects its caps',
    covers: ['facets.counts', 'facets.filters', 'facets.caps'],
    run: async (ctx) => {
      const r = ctx.read
      const core = inCore(ctx.f)
      for (const field of filterFields) {
        const facet = await facetOf(ctx, field, { range: coreRange, filters: {}, expanded: false })
        const wanted = counts(core.map(fieldOf[field]))
        expect(wanted.size).toBeLessThanOrEqual(20)
        expect(new Map(facet.values.map((v) => [v.value, v.count])), field).toEqual(wanted)
        expect(facet.values.every((v) => !v.capped)).toBe(true)
        expect(facet.more).toBe(false)
        expect(facet.scanned).toBe(core.length)
        expect(facet.approximate).toBe(false)
        const ordered = facet.values.map((v) => v.count)
        expect(ordered).toEqual([...ordered].sort((a, b) => b - a))
      }
      const filters: WorkflowFilters = { status: ['ERROR'] }
      const named = await facetOf(ctx, 'name', { range: coreRange, filters, expanded: false })
      expect(new Map(named.values.map((v) => [v.value, v.count]))).toEqual(
        counts(matching(core, filters).map((w) => w.name)),
      )
      const own = await facetOf(ctx, 'status', { range: coreRange, filters, expanded: false })
      expect(new Map(own.values.map((v) => [v.value, v.count]))).toEqual(
        counts(core.map((w) => w.status)),
      )
      const two: WorkflowFilters = { status: ['ERROR', 'SUCCESS'], name: [core[0]?.name ?? null] }
      const together = await r.readFacets(
        ctx.url,
        { fields: filterFields, range: coreRange, filters: two, expanded: [] },
        ctx.settings,
      )
      for (const field of filterFields) {
        expect(new Map(together[field].values.map((v) => [v.value, v.count])), field).toEqual(
          counts(matching(core, two, field).map(fieldOf[field])),
        )
        expect(together[field].scanned).toBe(core.length)
      }

      const executor = await facetOf(ctx, 'executor', {
        range: overRange,
        filters: {},
        expanded: false,
      })
      expect(executor.values).toEqual([{ value: 'bulk-exec', count: 10_000, capped: true }])
      const names = await facetOf(ctx, 'name', { range: overRange, filters: {}, expanded: false })
      const perName = (k: number) => Math.floor((overRows - 1 - k) / bulkQueues) + 1
      expect(names.values).toHaveLength(20)
      expect(names.more).toBe(true)
      expect(names.scanned).toBe(overRows)
      expect(names.approximate).toBe(false)
      for (const value of names.values) {
        const k = Number(String(value.value).replace('bulk-bo-', ''))
        expect(value.count).toBe(perName(k))
      }
      const expanded = await facetOf(ctx, 'name', { range: overRange, filters: {}, expanded: true })
      expect(expanded.values).toHaveLength(bulkQueues)
      expect(expanded.more).toBe(false)
      const scanned = await facetOf(ctx, 'name', {
        range: overRange,
        filters: {},
        expanded: false,
        scanCap: 500,
      })
      expect(scanned.scanned).toBe(500)
      expect(scanned.approximate).toBe(true)

      const wide = await facetOf(ctx, 'name', { range: wideRange, filters: {}, expanded: true })
      expect(wide.values).toHaveLength(500)
      expect(wide.more).toBe(true)
      expect(wide.values.every((v) => v.count === 1)).toBe(true)
      const top = await facetOf(ctx, 'name', { range: wideRange, filters: {}, expanded: false })
      expect(top.values).toHaveLength(20)
      expect(top.more).toBe(true)
    },
  },
  {
    key: 'readApplications',
    name: 'readApplications lists every application of the newest rows of the range, ignoring the filters, and says when it stops at its bound',
    covers: ['facets.applications'],
    run: async (ctx) => {
      const core = inCore(ctx.f)
      const all = await ctx.read.readApplications(ctx.url, { range: coreRange }, ctx.settings)
      expect(new Map(all.values.map((v) => [v.value, v.count]))).toEqual(
        counts(core.map(fieldOf.application)),
      )
      expect(all.scanned).toBe(core.length)
      expect(all.approximate).toBe(false)
      expect(all.more).toBe(false)
      const ordered = all.values.map((v) => v.count)
      expect(ordered).toEqual([...ordered].sort((a, b) => b - a))
      const exact = await ctx.read.readApplications(
        ctx.url,
        { range: coreRange, scanCap: core.length },
        ctx.settings,
      )
      expect(exact.approximate).toBe(false)
      const cut = await ctx.read.readApplications(
        ctx.url,
        { range: coreRange, scanCap: core.length - 1 },
        ctx.settings,
      )
      expect(cut.scanned).toBe(core.length - 1)
      expect(cut.approximate).toBe(true)
      expect(cut.values.reduce((sum, v) => sum + v.count, 0)).toBe(core.length - 1)
    },
  },
  {
    key: 'readUnreadableFields',
    name: 'readUnreadableFields names no facet column when the read role may select every column',
    covers: ['facets.column-privileges'],
    run: async (ctx) => {
      expect(await ctx.read.readUnreadableFields(ctx.url, filterFields, ctx.settings)).toEqual([])
    },
  },
  {
    key: 'readWorkflowDetail',
    name: 'readWorkflowDetail reads the status row, the split error and the inline error limit',
    covers: ['detail.fields', 'detail.error-limit'],
    run: async (ctx) => {
      const { f } = ctx
      for (const suffix of ['ok1', 'ok2', 'err1', 'err2', 'pend', 'enq1', 'canc']) {
        const seed = seedOf(f, suffix)
        const detail = await ctx.read.readWorkflowDetail(ctx.url, seed.id, ctx.settings)
        expect(detail, suffix).not.toBeNull()
        const shown = detail as NonNullable<typeof detail>
        expectSummary({ ...shown, bars: [] }, seed)
        const error = seed.splitError ?? seed.error
        expect(shown.serialization).toBe(seed.serialization)
        expect(shown.error).toBe(error)
        expect(shown.errorBytes).toBe(error === null ? null : bytes(error))
      }
      const over = await ctx.read.readWorkflowDetail(ctx.url, f.oversized.errorOver, ctx.settings)
      expect(over?.error).toBeNull()
      expect(over?.errorBytes).toBe(inlineLimit + 1)
      const edge = await ctx.read.readWorkflowDetail(ctx.url, f.oversized.errorEdge, ctx.settings)
      expect(edge?.error?.length).toBe(inlineLimit)
      expect(edge?.errorBytes).toBe(inlineLimit)
      expect(await ctx.read.readWorkflowDetail(ctx.url, f.id('missing'), ctx.settings)).toBeNull()
    },
  },
  {
    key: 'readWorkflowSteps',
    name: 'readWorkflowSteps pages 200 at a time with exact numbers, totals, failures and child ids',
    covers: ['steps.paging', 'steps.totals'],
    run: async (ctx) => {
      const { f } = ctx
      for (const suffix of ['ok1', 'err1', 'pend', 'parent']) {
        const own = f.steps.filter((s) => s.workflowId === f.id(suffix))
        const page = await ctx.read.readWorkflowSteps(
          ctx.url,
          { workflowId: f.id(suffix), after: null, withTotals: true },
          ctx.settings,
        )
        expect(page.steps, suffix).toEqual(
          own.map((s) => ({
            number: s.number,
            name: s.name,
            startedAt: s.startedAt,
            completedAt: s.completedAt,
            failed: s.error !== null,
            childWorkflowId: s.child,
          })),
        )
        expect(page.next).toBeNull()
        expect(page.total).toBe(own.length)
        expect(page.firstStepNumber).toBe(1)
      }
      const plain = await ctx.read.readWorkflowSteps(
        ctx.url,
        { workflowId: f.id('ok1'), after: null, withTotals: false },
        ctx.settings,
      )
      expect(plain.total).toBeNull()
      expect(plain.firstStepNumber).toBeNull()

      const id = f.id('steps-paged')
      const one = await ctx.read.readWorkflowSteps(
        ctx.url,
        { workflowId: id, after: null, withTotals: true },
        ctx.settings,
      )
      expect(one.steps.map((s) => s.number)).toEqual(Array.from({ length: 200 }, (_, k) => k + 1))
      expect(one.next).toBe(200)
      expect(one.total).toBe(stepsPaged)
      expect(one.firstStepNumber).toBe(1)
      const two = await ctx.read.readWorkflowSteps(
        ctx.url,
        { workflowId: id, after: 200, withTotals: false },
        ctx.settings,
      )
      expect(two.steps.map((s) => s.number)).toEqual(Array.from({ length: 200 }, (_, k) => k + 201))
      expect(two.next).toBe(400)
      const three = await ctx.read.readWorkflowSteps(
        ctx.url,
        { workflowId: id, after: 400, withTotals: false },
        ctx.settings,
      )
      expect(three.steps.map((s) => s.number)).toEqual(
        Array.from({ length: stepsPaged - 400 }, (_, k) => k + 401),
      )
      expect(three.next).toBeNull()

      const none = await ctx.read.readWorkflowSteps(
        ctx.url,
        { workflowId: f.id('missing'), after: null, withTotals: true },
        ctx.settings,
      )
      expect(none).toEqual({ steps: [], next: null, total: 0, firstStepNumber: null })
    },
  },
  {
    key: 'readWorkflowPayloads',
    name: 'readWorkflowPayloads reads split and inline columns, hides pickles and stops at 256 KiB',
    covers: ['payloads.split-and-inline', 'payloads.pickle-hidden', 'payloads.inline-limit'],
    run: async (ctx) => {
      const { f } = ctx
      const inline = await ctx.read.readWorkflowPayloads(ctx.url, f.id('ok1'), ctx.settings)
      expect(inline).toEqual({
        status: 'SUCCESS',
        serialization: 'portable_json',
        input: {
          kind: 'json',
          serialization: 'portable_json',
          bytes: bytes('{"positionalArgs":[1]}'),
          text: '{"positionalArgs":[1]}',
        },
        output: { kind: 'json', serialization: 'portable_json', bytes: 6, text: '"done"' },
      })
      const split = await ctx.read.readWorkflowPayloads(ctx.url, f.id('ok2'), ctx.settings)
      expect(split?.serialization).toBe('js_superjson')
      expect(split?.input).toEqual({
        kind: 'json',
        serialization: 'js_superjson',
        bytes: bytes('{"json":[2]}'),
        text: '{"json":[2]}',
      })
      expect(split?.output).toEqual({
        kind: 'json',
        serialization: 'js_superjson',
        bytes: bytes('{"json":"ok"}'),
        text: '{"json":"ok"}',
      })
      const pickled = await ctx.read.readWorkflowPayloads(ctx.url, f.id('pickle'), ctx.settings)
      expect(pickled?.input).toEqual({ kind: 'pickled', bytes: bytes('gASVBQAAAAAAAAB9lC4=') })
      expect(pickled?.output).toEqual({ kind: 'pickled', bytes: bytes('gASVBQAAAAAAAAB9lC4=') })
      const none = await ctx.read.readWorkflowPayloads(ctx.url, f.id('err1'), ctx.settings)
      expect(none?.input).toEqual({ kind: 'absent' })
      expect(none?.output).toEqual({ kind: 'absent' })
      const edge = await ctx.read.readWorkflowPayloads(
        ctx.url,
        f.oversized.inlineEdge,
        ctx.settings,
      )
      expect(edge?.output.kind).toBe('json')
      expect(edge?.output).toMatchObject({ bytes: inlineLimit })
      const over = await ctx.read.readWorkflowPayloads(
        ctx.url,
        f.oversized.inlineOver,
        ctx.settings,
      )
      expect(over?.output).toEqual({
        kind: 'large',
        serialization: 'portable_json',
        bytes: inlineLimit + 1,
      })
      expect(await ctx.read.readWorkflowPayloads(ctx.url, f.id('missing'), ctx.settings)).toBeNull()
    },
  },
  {
    key: 'readPayloadBody',
    name: 'readPayloadBody loads a large payload on request up to 16 MiB',
    covers: ['payloads.load-ceiling'],
    run: async (ctx) => {
      const { f } = ctx
      const loaded = await ctx.read.readPayloadBody(
        ctx.url,
        f.oversized.inlineOver,
        'output',
        ctx.settings,
      )
      expect(loaded?.part.kind).toBe('json')
      expect(loaded?.part).toMatchObject({ bytes: inlineLimit + 1 })
      const splitBody = await ctx.read.readPayloadBody(ctx.url, f.id('ok2'), 'input', ctx.settings)
      expect(splitBody?.part).toMatchObject({ kind: 'json', text: '{"json":[2]}' })
      const edgeBody = await ctx.read.readPayloadBody(ctx.url, f.huge.edge, 'output', ctx.settings)
      expect(edgeBody?.part.kind).toBe('json')
      expect(edgeBody?.part).toMatchObject({ bytes: loadCeiling })
      const overBody = await ctx.read.readPayloadBody(ctx.url, f.huge.over, 'output', ctx.settings)
      expect(overBody?.part).toEqual({
        kind: 'large',
        serialization: 'portable_json',
        bytes: loadCeiling + 1,
      })
      expect(
        await ctx.read.readPayloadBody(ctx.url, f.id('missing'), 'input', ctx.settings),
      ).toBeNull()
    },
  },
  {
    key: 'readWorkflowLineage',
    name: 'readWorkflowLineage follows parents and fork sources, cuts at 50 levels and refuses a loop',
    covers: ['related.lineage', 'related.depth-cap', 'related.loop-refused'],
    run: async (ctx) => {
      const { f } = ctx
      const grand = await ctx.read.readWorkflowLineage(ctx.url, f.id('grand'), ctx.settings)
      expect(grand.parents).toHaveLength(2)
      expectFound(grand.parents[0], seedOf(f, 'child1'))
      expectFound(grand.parents[1], seedOf(f, 'parent'))
      expect(grand.parentsTruncated).toBe(false)
      expect(grand.forkSources).toEqual([])
      const fork = await ctx.read.readWorkflowLineage(ctx.url, f.id('fork2'), ctx.settings)
      expect(fork.forkSources).toHaveLength(2)
      expectFound(fork.forkSources[0], seedOf(f, 'fork1'))
      expectFound(fork.forkSources[1], seedOf(f, 'ok1'))
      expect(fork.parents).toEqual([])
      const orphan = await ctx.read.readWorkflowLineage(ctx.url, f.id('orphan'), ctx.settings)
      expect(orphan.parents).toEqual([{ id: f.id('gone'), found: false }])
      const chain = await ctx.read.readWorkflowLineage(
        ctx.url,
        f.id(`chain-${chainLength - 1}`),
        ctx.settings,
      )
      expect(chain.parents).toHaveLength(50)
      expect(chain.parentsTruncated).toBe(true)
      expect(chain.parents.map((p) => p.id)).toEqual(
        Array.from({ length: 50 }, (_, k) => f.id(`chain-${chainLength - 2 - k}`)),
      )
      await expect(
        ctx.read.readWorkflowLineage(ctx.url, f.id('loopa'), ctx.settings),
      ).rejects.toBeInstanceOf(InvalidStoredDataError)
    },
  },
  {
    key: 'readRelatedWorkflows',
    name: 'readRelatedWorkflows pages children and forks 200 at a time with an exact total',
    covers: ['related.children-and-forks'],
    run: async (ctx) => {
      const { f } = ctx
      const children = await ctx.read.readRelatedWorkflows(
        ctx.url,
        { kind: 'children', workflowId: f.id('parent'), after: null, withTotal: true },
        ctx.settings,
      )
      expect(children.workflows).toHaveLength(2)
      expectFound(children.workflows[0], seedOf(f, 'child1'))
      expectFound(children.workflows[1], seedOf(f, 'child2'))
      expect(children.total).toBe(2)
      expect(children.next).toBeNull()
      const forks = await ctx.read.readRelatedWorkflows(
        ctx.url,
        { kind: 'forks', workflowId: f.id('ok1'), after: null, withTotal: false },
        ctx.settings,
      )
      expect(forks.workflows.map((w) => w.id)).toEqual([f.id('fork1')])
      expect(forks.total).toBeNull()
      const big = await ctx.read.readRelatedWorkflows(
        ctx.url,
        { kind: 'children', workflowId: f.id('big-parent'), after: null, withTotal: true },
        ctx.settings,
      )
      expect(big.workflows).toHaveLength(200)
      expect(big.total).toBe(bigParentChildren)
      expect(big.next).toEqual({
        createdAt: base + 29_000 + 199,
        workflowId: f.id('kid-199'),
      })
      const rest = await ctx.read.readRelatedWorkflows(
        ctx.url,
        { kind: 'children', workflowId: f.id('big-parent'), after: big.next, withTotal: false },
        ctx.settings,
      )
      expect(rest.workflows.map((w) => w.id)).toEqual([f.id('kid-200')])
      expect(rest.next).toBeNull()
    },
  },
  {
    key: 'readCancelScope',
    name: 'readCancelScope lists the descendants a cancel would reach, up to its cap',
    covers: ['scope.cancel'],
    run: async (ctx) => {
      const { f } = ctx
      const cancel = await ctx.read.readCancelScope(
        ctx.url,
        { workflowId: f.id('parent'), includeChildren: true, cap: 10 },
        ctx.settings,
      )
      expect(cancel).toMatchObject({
        found: true,
        schemaVersion: ctx.version,
        workflow: { id: f.id('parent'), status: 'PENDING' },
        truncated: false,
      })
      const family = [seedOf(f, 'child1'), seedOf(f, 'child2'), seedOf(f, 'grand')]
      if (cancel.found) {
        expect(new Map(cancel.descendants.map((d) => [d.id, d.status]))).toEqual(
          new Map(family.map((w) => [w.id, w.status])),
        )
      }
      const small = await ctx.read.readCancelScope(
        ctx.url,
        { workflowId: f.id('parent'), includeChildren: true, cap: 2 },
        ctx.settings,
      )
      expect(small.found && small.descendants.length).toBe(2)
      expect(small.found && small.truncated).toBe(true)
      const alone = await ctx.read.readCancelScope(
        ctx.url,
        { workflowId: f.id('parent'), includeChildren: false, cap: 2 },
        ctx.settings,
      )
      expect(alone.found && alone.descendants).toEqual([])
      expect(
        await ctx.read.readCancelScope(
          ctx.url,
          { workflowId: f.id('missing'), includeChildren: true, cap: 2 },
          ctx.settings,
        ),
      ).toEqual({ found: false, schemaVersion: ctx.version })
    },
  },
  {
    key: 'readBulkMatches',
    name: 'readBulkMatches finds exactly the workflows the list counts for the same filter, and refuses past its cap',
    covers: ['bulk.matches'],
    run: async (ctx) => {
      const { f } = ctx
      const core = inCore(f)
      const all = await ctx.read.readBulkMatches(
        ctx.url,
        { range: coreRange, filters: {}, search: null, cap: 1_000_000 },
        ctx.settings,
      )
      expect(all).toMatchObject({ schemaVersion: ctx.version, overCap: false })
      expect(all.targets.map((t) => t.id).sort()).toEqual(core.map((w) => w.id).sort())
      const statusOfSeed = new Map(core.map((w) => [w.id, w.status]))
      for (const target of all.targets) {
        expect(target.status, target.id).toBe(statusOfSeed.get(target.id))
      }
      const status = core[0]?.status as string
      const filters: WorkflowFilters = { status: [status] }
      const filtered = await ctx.read.readBulkMatches(
        ctx.url,
        { range: coreRange, filters, search: null, cap: 1_000_000 },
        ctx.settings,
      )
      const expected = matching(core, filters).map((w) => w.id)
      expect(filtered.targets.map((t) => t.id).sort()).toEqual([...expected].sort())
      const counted = await ctx.read.countWorkflows(ctx.url, coreRange, ctx.settings, filters)
      expect(counted.capped).toBe(false)
      expect(filtered.targets).toHaveLength(counted.count)
      expect(expected.length).toBeGreaterThan(1)
      const exact = await ctx.read.readBulkMatches(
        ctx.url,
        { range: coreRange, filters, search: null, cap: expected.length },
        ctx.settings,
      )
      expect(exact.overCap).toBe(false)
      expect(exact.targets).toHaveLength(expected.length)
      const over = await ctx.read.readBulkMatches(
        ctx.url,
        { range: coreRange, filters, search: null, cap: expected.length - 1 },
        ctx.settings,
      )
      expect(over).toEqual({
        schemaVersion: ctx.version,
        targets: [],
        overCap: true,
      })
    },
  },
  {
    key: 'readBulkTargets',
    name: 'readBulkTargets reads the state of each id and of its parent, and leaves out an id that does not exist',
    covers: ['bulk.targets'],
    run: async (ctx) => {
      const { f } = ctx
      const sample = inCore(f).slice(0, 5)
      const missing = f.id('missing')
      const read = await ctx.read.readBulkTargets(
        ctx.url,
        [...sample.map((w) => w.id), missing],
        ctx.settings,
      )
      expect(read.schemaVersion).toBe(ctx.version)
      const byId = new Map(read.targets.map((t) => [t.id, t]))
      expect(byId.has(missing)).toBe(false)
      for (const w of sample) {
        const parent = f.workflows.find((p) => p.id === w.parentId)
        expect(byId.get(w.id), w.id).toEqual({
          id: w.id,
          status: w.status,
          parentStatus: parent?.status ?? null,
        })
      }
      const child = seedOf(f, 'child1')
      const parent = seedOf(f, 'parent')
      const nested = await ctx.read.readBulkTargets(ctx.url, [child.id], ctx.settings)
      expect(nested.targets).toEqual([
        { id: child.id, status: child.status, parentStatus: parent.status },
      ])
      const padded = [...Array.from({ length: 1_004 }, (_, i) => `${f.p}-absent-${i}`), child.id]
      const chunked = await ctx.read.readBulkTargets(ctx.url, padded, ctx.settings)
      expect(chunked.targets.map((t) => t.id)).toEqual([child.id])
    },
  },
  {
    key: 'readDeleteScope',
    name: 'readDeleteScope reads the parent and the descendants, with the count and depth caps',
    covers: ['scope.delete', 'scope.depth-cap'],
    run: async (ctx) => {
      const { f } = ctx
      const kid = await ctx.read.readDeleteScope(
        ctx.url,
        { workflowId: f.id('child1'), includeChildren: false, cap: 10 },
        ctx.settings,
      )
      expect(kid.found && kid.parent).toEqual({ id: f.id('parent'), status: 'PENDING' })
      expect(kid.found && kid.workflow.updatedAt).toBe(String(seedOf(f, 'child1').updatedAt))
      const deep = await ctx.read.readDeleteScope(
        ctx.url,
        { workflowId: f.id('deep-0'), includeChildren: true, cap: 5_000 },
        ctx.settings,
      )
      expect(deep.found && deep.tooDeep).toBe(true)
      expect(deep.found && deep.truncated).toBe(true)
      const big = await ctx.read.readDeleteScope(
        ctx.url,
        { workflowId: f.id('big-parent'), includeChildren: true, cap: 10_000 },
        ctx.settings,
      )
      expect(big.found && big.descendants.length).toBe(bigParentChildren)
      expect(big.found && big.truncated).toBe(false)
      const capped = await ctx.read.readDeleteScope(
        ctx.url,
        { workflowId: f.id('big-parent'), includeChildren: true, cap: 200 },
        ctx.settings,
      )
      expect(capped.found && capped.descendants.length).toBe(200)
      expect(capped.found && capped.truncated).toBe(true)
    },
  },
  {
    key: 'readExistingWorkflows',
    name: 'readExistingWorkflows returns only the ids that exist',
    covers: ['scope.existing'],
    run: async (ctx) => {
      const { f } = ctx
      expect(
        (
          await ctx.read.readExistingWorkflows(
            ctx.url,
            [f.id('ok1'), f.id('missing'), f.id('child1')],
            ctx.settings,
          )
        ).sort(),
      ).toEqual([f.id('child1'), f.id('ok1')].sort())
    },
  },
  {
    key: 'readRestartContext',
    name: 'readRestartContext reads the stored steps up to 10,000 and whether a start step exists',
    covers: ['context.restart'],
    run: async (ctx) => {
      const { f } = ctx
      const restart = await ctx.read.readRestartContext(
        ctx.url,
        { workflowId: f.id('ok1'), withSteps: true, startStep: 2 },
        ctx.settings,
      )
      expect(restart).toMatchObject({
        found: true,
        schemaVersion: ctx.version,
        workflow: { id: f.id('ok1'), status: 'SUCCESS' },
        steps: [1, 2, 3].map((id) => ({ id, name: `step_${id}` })),
        stepsTruncated: false,
        startStepStored: true,
      })
      const absent = await ctx.read.readRestartContext(
        ctx.url,
        { workflowId: f.id('ok1'), withSteps: false, startStep: 99 },
        ctx.settings,
      )
      expect(absent.found && absent.steps).toEqual([])
      expect(absent.found && absent.startStepStored).toBe(false)
      const none = await ctx.read.readRestartContext(
        ctx.url,
        { workflowId: f.id('ok1'), withSteps: false, startStep: null },
        ctx.settings,
      )
      expect(none.found && none.startStepStored).toBeNull()
      const longest = await ctx.read.readRestartContext(
        ctx.url,
        { workflowId: f.id('steps-capped'), withSteps: true, startStep: null },
        ctx.settings,
      )
      expect(longest.found && longest.steps.length).toBe(stepsCapped - 1)
      expect(longest.found && longest.stepsTruncated).toBe(true)
      expect(
        await ctx.read.readRestartContext(
          ctx.url,
          { workflowId: f.id('missing'), withSteps: true, startStep: null },
          ctx.settings,
        ),
      ).toEqual({ found: false, schemaVersion: ctx.version })
    },
  },
  {
    key: 'readForkContext',
    name: 'readForkContext reads the workflow and, from schema 126, the registered queues up to 500',
    covers: ['context.fork', 'context.queue-cap'],
    run: async (ctx) => {
      const { f } = ctx
      const fork = await ctx.read.readForkContext(
        ctx.url,
        { workflowId: f.id('ok2'), withSteps: true, startStep: null },
        ctx.settings,
      )
      expect(fork).toMatchObject({
        found: true,
        schemaVersion: ctx.version,
        workflow: {
          id: f.id('ok2'),
          status: 'SUCCESS',
          name: 'checkout',
          queue: 'payments',
          applicationName: 'shop',
          applicationVersion: 'v2',
        },
      })
      const noSteps = await ctx.read.readForkContext(
        ctx.url,
        { workflowId: f.id('ok2'), withSteps: false, startStep: null },
        ctx.settings,
      )
      expect(noSteps.found && noSteps.queues).toEqual([])
      if (ctx.version >= forkQueuesSince) {
        expect(fork.found && fork.queues).toHaveLength(queueCap)
        expect(fork.found && fork.queues.slice(0, 3)).toEqual(f.queues)
        expect(fork.found && fork.queuesTruncated).toBe(true)
      } else {
        expect(fork.found && fork.queues).toEqual([])
        expect(fork.found && fork.queuesTruncated).toBe(false)
      }
      expect(f.queues.length + extraQueues).toBeGreaterThan(queueCap)
      expect(
        await ctx.read.readForkContext(
          ctx.url,
          { workflowId: f.id('missing'), withSteps: true, startStep: null },
          ctx.settings,
        ),
      ).toEqual({ found: false, schemaVersion: ctx.version })
    },
  },
  {
    key: 'readEnqueueContext',
    name: 'readEnqueueContext lists the registered queues from schema 126, up to 500',
    covers: ['context.enqueue', 'context.queue-cap'],
    run: async (ctx) => {
      const enqueue = await ctx.read.readEnqueueContext(ctx.url, ctx.settings)
      if (ctx.version >= forkQueuesSince) {
        expect(enqueue.queues).toHaveLength(queueCap)
        expect(enqueue.queues.slice(0, 3)).toEqual(ctx.f.queues)
        expect(enqueue.queuesTruncated).toBe(true)
        expect(enqueue.schemaVersion).toBe(ctx.version)
      } else {
        expect(enqueue).toEqual({ schemaVersion: ctx.version, queues: [], queuesTruncated: false })
      }
    },
  },
  {
    key: 'readExecutors',
    name: 'readExecutors infers executors from recent executor ids, capped at 10,000 rows',
    covers: ['executors.inferred', 'executors.cap'],
    run: async (ctx) => {
      const nowMs = coreRange.toMs
      const qualifying = recentExecutors(ctx.f, nowMs - 3_600_000)
      const view = await ctx.read.readExecutors(ctx.url, { nowMs }, ctx.settings)
      expect(view.truncated).toBe(false)
      expect(view.asOfMs).toBe(nowMs)
      expect(viewGroups(view)).toEqual(groupExecutors(qualifying))
      const lasts = view.executors.map((e) => e.lastActivityMs)
      expect(lasts).toEqual([...lasts].sort((a, b) => b - a))

      const newest = [...qualifying].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3)
      const capped = await ctx.read.readExecutors(ctx.url, { nowMs, cap: 3 }, ctx.settings)
      expect(capped.truncated).toBe(true)
      expect(viewGroups(capped)).toEqual(groupExecutors(newest))

      const later = exactRange.toMs
      const recent = recentExecutors(ctx.f, later - 3_600_000)
      const full = await ctx.read.readExecutors(ctx.url, { nowMs: later }, ctx.settings)
      expect(full.scanCap).toBe(executorScanCap)
      expect(full.truncated).toBe(true)
      const wanted = groupExecutors(recent)
      wanted.set(JSON.stringify(['bulk-exec', 'bulkapp', 'vb']), {
        last: exactStart + exactRows - 1 + 10,
        active: 0,
      })
      expect(viewGroups(full)).toEqual(wanted)
    },
  },
  {
    key: 'listSchedules',
    name: 'listSchedules lists schedules with their context format and stops at 1,000',
    covers: ['schedules.list', 'schedules.cap'],
    run: async (ctx) => {
      const listed = await ctx.read.listSchedules(ctx.url, ctx.settings)
      expect(listed.capped).toBe(true)
      expect(listed.schemaVersion).toBe(ctx.version)
      expect(listed.schedules).toHaveLength(1_000)
      expect(extraSchedules + ctx.f.schedules.length).toBeGreaterThan(1_000)
      const own = new Map(listed.schedules.map((s) => [s.name, s]))
      for (const seed of ctx.f.schedules) {
        expect(own.get(seed.name), seed.name).toEqual({
          name: seed.name,
          workflow: seed.workflow,
          cron: seed.cron,
          status: seed.status,
          queue: seed.queue,
          application: seed.application,
          timezone: seed.timezone,
          automaticBackfill: seed.automaticBackfill,
          lastFiredAt: null,
          context: { format: seed.format, bytes: bytes(seed.context) },
        })
      }
      const names = listed.schedules.map((s) => s.name)
      expect(names.slice(0, 3)).toEqual(ctx.f.schedules.map((s) => s.name).sort())
    },
  },
  {
    key: 'readOverviewCounts',
    name: 'readOverviewCounts counts statuses and queues in the range, and shows at most 50 queues',
    covers: ['overview.counts', 'overview.row-cap', 'overview.scan-bound'],
    run: async (ctx) => {
      const core = inCore(ctx.f)
      const overview = await ctx.read.readOverviewCounts(ctx.url, coreRange, 250_000, ctx.settings)
      expect(new Map(overview.statuses.map((s) => [s.status, s.count]))).toEqual(
        counts(core.map((w) => w.status)),
      )
      const queued = counts(core.flatMap((w) => (w.queue === null ? [] : [w.queue])))
      expect(new Map(overview.queues.map((q) => [q.queue, q.count]))).toEqual(queued)
      expect(overview.queues.map((q) => q.count)).toEqual(
        sortedEntries(queued).map(([, count]) => count),
      )
      expect(overview.queuesTruncated).toBe(false)
      expect(overview.scan).toEqual({ rows: 250_000, cut: false, since: null })
      const newest = await ctx.read.readOverviewCounts(ctx.url, coreRange, 1, ctx.settings)
      expect(newest.statuses.reduce((sum, s) => sum + s.count, 0)).toBe(1)
      expect(newest.scan).toMatchObject({ rows: 1, cut: true })
      const bulk = await ctx.read.readOverviewCounts(ctx.url, overRange, 250_000, ctx.settings)
      expect(bulk.statuses).toEqual([{ status: 'SUCCESS', count: overRows }])
      expect(bulk.queues).toHaveLength(50)
      expect(bulk.queuesTruncated).toBe(true)
    },
  },
  {
    key: 'readRates',
    name: 'readRates buckets started, succeeded and failed workflows into 30 buckets',
    covers: ['overview.rates'],
    run: async (ctx) => {
      const core = inCore(ctx.f)
      const rates = await ctx.read.readRates(ctx.url, coreRange, 250_000, ctx.settings)
      const bucketMs = Math.ceil((coreRange.toMs - coreRange.fromMs) / 30)
      expect(rates.bucketMs).toBe(bucketMs)
      const wanted = Array.from({ length: 30 }, (_, i) => ({
        startMs: coreRange.fromMs + i * bucketMs,
        started: 0,
        succeeded: 0,
        failed: 0,
        coverage: 'read',
      }))
      const put = (moment: number | null, kind: 'started' | 'succeeded' | 'failed') => {
        if (moment === null || moment < coreRange.fromMs || moment >= coreRange.toMs) {
          return
        }
        const bucket = wanted[Math.floor((moment - coreRange.fromMs) / bucketMs)]
        if (bucket !== undefined) {
          bucket[kind] += 1
        }
      }
      for (const w of core) {
        put(w.startedAt ?? (w.queue === null ? w.createdAt : null), 'started')
        put(w.status === 'SUCCESS' ? w.completedAt : null, 'succeeded')
        put(
          w.status === 'ERROR' || w.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'
            ? w.completedAt
            : null,
          'failed',
        )
      }
      expect(rates.buckets).toEqual(wanted)
      expect(rates.scan).toEqual({ rows: 250_000, cut: false, since: null })
      expect(wanted.reduce((sum, b) => sum + b.started, 0)).toBeGreaterThan(0)
    },
  },
  {
    key: 'readQueueWait',
    name: 'readQueueWait gives the median, 95th percentile and longest wait per queue, at most 50 queues',
    covers: ['overview.queue-wait', 'overview.row-cap'],
    run: async (ctx) => {
      const core = inCore(ctx.f)
      const waits = new Map<string, number[]>()
      for (const w of core) {
        if (w.queue !== null && w.startedAt !== null && w.startedAt >= w.createdAt) {
          waits.set(w.queue, [...(waits.get(w.queue) ?? []), w.startedAt - w.createdAt])
        }
      }
      const wait = await ctx.read.readQueueWait(ctx.url, coreRange, 250_000, ctx.settings)
      expect(new Map(wait.queues.map((q) => [q.queue, q]))).toEqual(
        new Map(
          [...waits].map(([queue, values]) => {
            const sorted = [...values].sort((a, b) => a - b)
            return [
              queue,
              {
                queue,
                samples: sorted.length,
                p50Ms: discrete(sorted, 0.5),
                p95Ms: discrete(sorted, 0.95),
                maxMs: sorted.at(-1) as number,
              },
            ]
          }),
        ),
      )
      expect(wait.truncated).toBe(false)
      const many = await ctx.read.readQueueWait(ctx.url, overRange, 250_000, ctx.settings)
      expect(many.queues).toHaveLength(50)
      expect(many.truncated).toBe(true)
    },
  },
  {
    key: 'readOldestEnqueued',
    name: 'readOldestEnqueued returns the oldest enqueued workflow',
    covers: ['overview.oldest-enqueued'],
    run: async (ctx) => {
      const oldest = inCore(ctx.f)
        .filter((w) => w.status === 'ENQUEUED')
        .sort((a, b) => a.createdAt - b.createdAt)[0] as SeedWorkflow
      expect(await ctx.read.readOldestEnqueued(ctx.url, ctx.settings)).toEqual({
        id: oldest.id,
        name: oldest.name,
        queue: oldest.queue,
        createdAt: oldest.createdAt,
      })
    },
  },
  {
    key: 'readDurations',
    name: 'readDurations gives the duration percentiles per workflow name, at most 50 names',
    covers: ['overview.durations', 'overview.row-cap'],
    run: async (ctx) => {
      const tooks = new Map<string, number[]>()
      for (const w of inCore(ctx.f)) {
        const from = w.startedAt ?? w.createdAt
        if (
          ['SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(w.status) &&
          w.completedAt !== null &&
          w.completedAt >= from
        ) {
          tooks.set(w.name, [...(tooks.get(w.name) ?? []), w.completedAt - from])
        }
      }
      const durations = await ctx.read.readDurations(ctx.url, coreRange, 250_000, ctx.settings)
      expect(new Map(durations.names.map((n) => [n.name, n]))).toEqual(
        new Map(
          [...tooks].map(([name, values]) => {
            const sorted = [...values].sort((a, b) => a - b)
            return [
              name,
              {
                name,
                samples: sorted.length,
                p50Ms: discrete(sorted, 0.5),
                p95Ms: discrete(sorted, 0.95),
                p99Ms: discrete(sorted, 0.99),
                maxMs: sorted.at(-1) as number,
              },
            ]
          }),
        ),
      )
      expect(durations.truncated).toBe(false)
      const many = await ctx.read.readDurations(ctx.url, overRange, 250_000, ctx.settings)
      expect(many.names).toHaveLength(50)
      expect(many.truncated).toBe(true)
    },
  },
  {
    key: 'readIndexCoverage',
    name: 'readIndexCoverage recognizes a recipe by its columns and a prefix or trigram index by its operator class, and ignores the SDK indexes',
    covers: ['index.catalog', 'index.prefix', 'index.trigram'],
    mutates: true,
    run: async (ctx) => {
      const none: CatalogCoverage = {
        coverage: { name: 'none', applicationVersion: 'none', executor: 'none', user: 'none' },
        prefix: { name: false, id: false },
        trigram: false,
      }
      same(await ctx.read.readIndexCoverage(ctx.url, ctx.settings), none)
      const admin = new pg.Client({ connectionString: ctx.adminUrl })
      await admin.connect()
      const drop =
        'DROP INDEX IF EXISTS dbos.contract_name, dbos.contract_executor, dbos.contract_user, dbos.contract_prefix_name, dbos.contract_prefix_id, dbos.contract_trigram'
      try {
        await admin.query(
          'CREATE INDEX contract_name ON dbos.workflow_status (name, created_at DESC)',
        )
        await admin.query(
          'CREATE INDEX contract_executor ON dbos.workflow_status (executor_id, created_at DESC) WHERE executor_id IS NOT NULL',
        )
        await admin.query('CREATE INDEX contract_user ON dbos.workflow_status (authenticated_user)')
        const recognized: CatalogCoverage = {
          coverage: {
            name: 'full',
            applicationVersion: 'none',
            executor: 'set-values',
            user: 'none',
          },
          prefix: { name: false, id: false },
          trigram: false,
        }
        same(await ctx.read.readIndexCoverage(ctx.url, ctx.settings), recognized)

        await admin.query(
          'CREATE INDEX contract_prefix_name ON dbos.workflow_status (name text_pattern_ops)',
        )
        const byName: CatalogCoverage = { ...recognized, prefix: { name: true, id: false } }
        same(await ctx.read.readIndexCoverage(ctx.url, ctx.settings), byName)
        await admin.query(
          'CREATE INDEX contract_prefix_id ON dbos.workflow_status (workflow_uuid text_pattern_ops)',
        )
        const byBoth: CatalogCoverage = { ...recognized, prefix: { name: true, id: true } }
        same(await ctx.read.readIndexCoverage(ctx.url, ctx.settings), byBoth)

        await admin.query('CREATE EXTENSION pg_trgm')
        await admin.query(
          'CREATE INDEX contract_trigram ON dbos.workflow_status USING gin (name gin_trgm_ops)',
        )
        const byTrigram: CatalogCoverage = { ...byBoth, trigram: true }
        same(await ctx.read.readIndexCoverage(ctx.url, ctx.settings), byTrigram)
      } finally {
        await admin.query(drop)
        await admin.query('DROP EXTENSION IF EXISTS pg_trgm')
        await admin.end()
      }
      same(await ctx.read.readIndexCoverage(ctx.url, ctx.settings), none)
    },
  },
]

export const readChecks: Check[] = [
  ...coreChecks,
  ...searchChecks,
  ...queueChecks,
  ...communicationChecks,
]

export const smoke: Record<string, (ctx: Ctx) => Promise<unknown>> = {
  listWorkflows: (c) =>
    c.read.listWorkflows(c.url, { range: coreRange, after: null, limit: 5 }, c.settings),
  countWorkflows: (c) => c.read.countWorkflows(c.url, coreRange, c.settings),
  readWorkflowList: (c) =>
    c.read.readWorkflowList(
      c.url,
      { range: coreRange, after: null, limit: 5, totalRange: null },
      c.settings,
    ),
  readFacets: (c) =>
    c.read.readFacets(
      c.url,
      { fields: ['status'], range: coreRange, filters: {}, expanded: [] },
      c.settings,
    ),
  readScanProbe: (c) => c.read.readScanProbe(c.url, coreRange, 3, c.settings),
  readApplications: (c) => c.read.readApplications(c.url, { range: coreRange }, c.settings),
  readUnreadableFields: (c) => c.read.readUnreadableFields(c.url, ['status'], c.settings),
  listSchedules: (c) => c.read.listSchedules(c.url, c.settings),
  readWorkflowDetail: (c) => c.read.readWorkflowDetail(c.url, c.f.id('ok1'), c.settings),
  readWorkflowSteps: (c) =>
    c.read.readWorkflowSteps(
      c.url,
      { workflowId: c.f.id('ok1'), after: null, withTotals: false },
      c.settings,
    ),
  readWorkflowLineage: (c) => c.read.readWorkflowLineage(c.url, c.f.id('ok1'), c.settings),
  readRelatedWorkflows: (c) =>
    c.read.readRelatedWorkflows(
      c.url,
      { kind: 'children', workflowId: c.f.id('ok1'), after: null, withTotal: false },
      c.settings,
    ),
  readExecutors: (c) => c.read.readExecutors(c.url, { nowMs: coreRange.toMs }, c.settings),
  readCancelScope: (c) =>
    c.read.readCancelScope(
      c.url,
      { workflowId: c.f.id('ok1'), includeChildren: false, cap: 1 },
      c.settings,
    ),
  readDeleteScope: (c) =>
    c.read.readDeleteScope(
      c.url,
      { workflowId: c.f.id('ok1'), includeChildren: false, cap: 1 },
      c.settings,
    ),
  readBulkMatches: (c) =>
    c.read.readBulkMatches(
      c.url,
      { range: coreRange, filters: {}, search: null, cap: 10 },
      c.settings,
    ),
  readBulkTargets: (c) => c.read.readBulkTargets(c.url, [c.f.id('ok1')], c.settings),
  readExistingWorkflows: (c) => c.read.readExistingWorkflows(c.url, [c.f.id('ok1')], c.settings),
  readRestartContext: (c) =>
    c.read.readRestartContext(
      c.url,
      { workflowId: c.f.id('ok1'), withSteps: false, startStep: null },
      c.settings,
    ),
  readForkContext: (c) =>
    c.read.readForkContext(
      c.url,
      { workflowId: c.f.id('ok1'), withSteps: false, startStep: null },
      c.settings,
    ),
  readEnqueueContext: (c) => c.read.readEnqueueContext(c.url, c.settings),
  readOverviewCounts: (c) => c.read.readOverviewCounts(c.url, coreRange, 250_000, c.settings),
  readRates: (c) => c.read.readRates(c.url, coreRange, 250_000, c.settings),
  readQueueWait: (c) => c.read.readQueueWait(c.url, coreRange, 250_000, c.settings),
  readOldestEnqueued: (c) => c.read.readOldestEnqueued(c.url, c.settings),
  readDurations: (c) => c.read.readDurations(c.url, coreRange, 250_000, c.settings),
  readIndexCoverage: (c) => c.read.readIndexCoverage(c.url, c.settings),
  readWorkflowPayloads: (c) => c.read.readWorkflowPayloads(c.url, c.f.id('ok1'), c.settings),
  readPayloadBody: (c) => c.read.readPayloadBody(c.url, c.f.id('ok1'), 'input', c.settings),
  readWorkflowCommunication: (c) =>
    c.read.readWorkflowCommunication(c.url, c.f.comm.workflow, c.settings),
  readCommunicationPage: (c) =>
    c.read.readCommunicationPage(
      c.url,
      c.f.comm.workflow,
      { section: 'events', after: null },
      c.settings,
    ),
  readStreamValues: (c) =>
    c.read.readStreamValues(c.url, c.f.comm.workflow, 'v-vals', -1, c.settings),
  readQueues: (c) => c.read.readQueues(c.url, c.settings),
  readQueueWaiting: (c) => c.read.readQueueWaiting(c.url, 'payments', c.settings),
  readScheduleActionContext: (c) =>
    c.read.readScheduleActionContext(c.url, c.settings, { name: null, applications: 'none' }),
  readCommunicationValue: (c) =>
    c.read.readCommunicationValue(
      c.url,
      c.f.comm.workflow,
      { kind: 'event', key: 'e-000' },
      c.settings,
    ),
}

export { wideRows }

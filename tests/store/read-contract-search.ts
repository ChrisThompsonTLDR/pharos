import { expect } from 'vitest'
import type { WorkflowFilters } from '../../src/server/dbos/filters'
import type { SearchScope, SortField } from '../../src/server/dbos/listOrder'
import { type Check, type Ctx, facetOf } from './read-contract-context'
import {
  base,
  coreRange,
  type Fixture,
  type SeedWorkflow,
  stepsCapped,
  stepsPaged,
} from './read-contract-data'

function newestFirst(a: SeedWorkflow, b: SeedWorkflow): number {
  return b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1)
}

function inCore(f: Fixture): SeedWorkflow[] {
  return f.workflows
    .filter((w) => w.createdAt >= coreRange.fromMs && w.createdAt < coreRange.toMs)
    .sort(newestFirst)
}

function stepCount(f: Fixture, id: string): number {
  if (id === f.id('steps-paged')) {
    return stepsPaged
  }
  if (id === f.id('steps-capped')) {
    return stepsCapped
  }
  return f.steps.filter((s) => s.workflowId === id).length
}

type Key = string | number | null

function keyOf(f: Fixture, w: SeedWorkflow, field: SortField): Key {
  switch (field) {
    case 'status':
      return w.status
    case 'name':
      return w.name
    case 'queue':
      return w.queue
    case 'duration':
      return w.completedAt === null ? null : w.completedAt - (w.startedAt ?? w.createdAt)
    case 'steps':
      return stepCount(f, w.id)
  }
}

function compare(a: Key, b: Key, direction: 'asc' | 'desc'): number {
  if (a === null || b === null) {
    return a === b ? 0 : a === null ? 1 : -1
  }
  const order = typeof a === 'number' ? a - (b as number) : a < (b as string) ? -1 : a > b ? 1 : 0
  return direction === 'asc' ? order : -order
}

function lower(text: string): string {
  return text.toLowerCase()
}

function prefixMatches(w: SeedWorkflow, text: string): boolean {
  return w.name.startsWith(text) || w.id.startsWith(text)
}

function containsMatches(w: SeedWorkflow, text: string): boolean {
  return lower(w.name).includes(lower(text))
}

const sortFieldsUnderTest: SortField[] = ['status', 'name', 'queue', 'duration', 'steps']

export const searchChecks: Check[] = [
  {
    key: 'sort',
    name: 'sorting orders the newest rows of a range by a column, nulls last, and pages by offset',
    covers: ['list.sort', 'list.sort-cap'],
    run: async (ctx: Ctx) => {
      const { f } = ctx
      const newest = inCore(f)
      expect(newest.length).toBeGreaterThan(200)
      expect(newest.length).toBeLessThan(400)
      const safeNames = [...new Set(newest.map((w) => w.name))].filter((n) => /^[a-z]+$/.test(n))
      const everyRow = (
        sort: { field: SortField; direction: 'asc' | 'desc' },
        filters: WorkflowFilters,
      ) =>
        ctx.read.listWorkflows(
          ctx.url,
          {
            range: coreRange,
            after: null,
            limit: 200,
            filters,
            order: { sort, cap: 400, offset: 0 },
          },
          ctx.settings,
        )
      for (const field of sortFieldsUnderTest) {
        for (const direction of ['asc', 'desc'] as const) {
          const filters: WorkflowFilters = field === 'name' ? { name: safeNames } : {}
          const label = `${field} ${direction}`
          const pool = newest.filter((w) => field !== 'name' || safeNames.includes(w.name))
          const first = await everyRow({ field, direction }, filters)
          expect(first.nextOffset, label).toBe(200)
          const second = await ctx.read.listWorkflows(
            ctx.url,
            {
              range: coreRange,
              after: null,
              limit: 200,
              filters,
              order: { sort: { field, direction }, cap: 400, offset: 200 },
            },
            ctx.settings,
          )
          expect(second.nextOffset, label).toBeNull()
          const rows = [...first.workflows, ...second.workflows]
          expect(rows.map((w) => w.id).sort(), label).toEqual(pool.map((w) => w.id).sort())
          const wanted = [...pool].sort((a, b) =>
            compare(keyOf(f, a, field), keyOf(f, b, field), direction),
          )
          expect(
            rows.map((w) => keyOf(f, seedOfId(f, w.id), field)),
            label,
          ).toEqual(wanted.map((w) => keyOf(f, w, field)))
          expect(first.next, label).toBeNull()
        }
      }

      const byDuration = (offset: number, limit: number) =>
        ctx.read.listWorkflows(
          ctx.url,
          {
            range: coreRange,
            after: null,
            limit,
            order: { sort: { field: 'duration', direction: 'desc' }, cap: 400, offset },
          },
          ctx.settings,
        )
      const wantedKeys = [...newest]
        .sort((a, b) => compare(keyOf(f, a, 'duration'), keyOf(f, b, 'duration'), 'desc'))
        .map((w) => keyOf(f, w, 'duration'))
      const durationKeys = (page: { workflows: { id: string }[] }) =>
        page.workflows.map((w) => keyOf(f, seedOfId(f, w.id), 'duration'))
      const first = await byDuration(0, 100)
      expect(durationKeys(first)).toEqual(wantedKeys.slice(0, 100))
      expect(first.nextOffset).toBe(100)
      const last = await byDuration(200, 100)
      expect(last.workflows).toHaveLength(newest.length - 200)
      expect(last.nextOffset).toBeNull()
      expect(durationKeys(last)).toEqual(wantedKeys.slice(200))
      expect(wantedKeys.at(-1)).toBeNull()

      const small = await ctx.read.listWorkflows(
        ctx.url,
        {
          range: coreRange,
          after: null,
          limit: 200,
          order: { sort: { field: 'name', direction: 'asc' }, cap: 5, offset: 0 },
        },
        ctx.settings,
      )
      expect(small.workflows.map((w) => w.id).sort()).toEqual(
        newest
          .slice(0, 5)
          .map((w) => w.id)
          .sort(),
      )

      const range = { range: coreRange, limit: 5 }
      await expect(
        ctx.read.listWorkflows(
          ctx.url,
          {
            ...range,
            after: { createdAt: base, workflowId: 'x' },
            order: { sort: { field: 'name', direction: 'asc' }, cap: 5, offset: 0 },
          },
          ctx.settings,
        ),
      ).rejects.toBeInstanceOf(RangeError)
      await expect(
        ctx.read.listWorkflows(
          ctx.url,
          {
            ...range,
            after: null,
            order: { sort: { field: 'name', direction: 'asc' }, cap: 0, offset: 0 },
          },
          ctx.settings,
        ),
      ).rejects.toBeInstanceOf(RangeError)
      await expect(
        ctx.read.listWorkflows(
          ctx.url,
          {
            ...range,
            after: null,
            order: { sort: { field: 'name', direction: 'asc' }, cap: 5, offset: -1 },
          },
          ctx.settings,
        ),
      ).rejects.toBeInstanceOf(RangeError)
    },
  },
  {
    key: 'search',
    name: 'search matches a name or id prefix (case sensitive) or text inside a name (case insensitive), escapes wildcards, and applies to the list, its total and the facets',
    covers: [
      'list.search-prefix',
      'list.search-contains',
      'list.search-exact-id',
      'facets.exact-id',
      'list.search-escaping',
      'list.search-scope',
    ],
    run: async (ctx: Ctx) => {
      const { f } = ctx
      const core = inCore(f)
      const list = (search: SearchScope, extra: { filters?: WorkflowFilters } = {}) =>
        ctx.read.listWorkflows(
          ctx.url,
          { range: coreRange, after: null, limit: 200, search, ...extra },
          ctx.settings,
        )
      const ids = (rows: readonly SeedWorkflow[]) => rows.slice(0, 200).map((w) => w.id)

      const prefixes = ['check', `${f.p}-ok`, `${f.p}-kid-1`, 'CHECK', 'rate%', 'zzz-none', 'ref']
      for (const text of prefixes) {
        const wanted = core.filter((w) => prefixMatches(w, text))
        const page = await list({ text, mode: 'prefix' })
        expect(
          page.workflows.map((w) => w.id),
          `prefix ${text}`,
        ).toEqual(ids(wanted))
      }
      expect(core.filter((w) => prefixMatches(w, 'check')).length).toBeGreaterThan(0)
      expect(core.filter((w) => prefixMatches(w, 'CHECK')).length).toBe(0)
      expect(core.filter((w) => prefixMatches(w, 'ref')).length).toBeGreaterThan(0)

      const containing = ['eckou', 'ECKOU', 'efun', '%', '_', '\\', 'rate%_lim']
      for (const text of containing) {
        const wanted = core.filter((w) => containsMatches(w, text))
        const page = await list({ text, mode: 'contains' })
        expect(
          page.workflows.map((w) => w.id),
          `contains ${text}`,
        ).toEqual(ids(wanted))
      }
      expect(
        core
          .filter((w) => containsMatches(w, 'efun'))
          .map((w) => w.name)
          .sort(),
      ).toEqual(['ReFundX', 'refund', 'refund'])
      expect(core.filter((w) => containsMatches(w, '%')).map((w) => w.name)).toEqual([
        'rate%_limit',
      ])

      const withFilter = await list(
        { text: 'efun', mode: 'contains' },
        { filters: { status: ['ERROR'] } },
      )
      expect(withFilter.workflows.map((w) => w.id)).toEqual(
        ids(core.filter((w) => containsMatches(w, 'efun') && w.status === 'ERROR')),
      )

      const one = await ctx.read.listWorkflows(
        ctx.url,
        {
          range: coreRange,
          after: null,
          limit: 1,
          search: { text: 'check', mode: 'prefix' },
        },
        ctx.settings,
      )
      const matches = core.filter((w) => prefixMatches(w, 'check'))
      expect(matches.length).toBeGreaterThan(1)
      expect(one.next).not.toBeNull()
      const two = await ctx.read.listWorkflows(
        ctx.url,
        {
          range: coreRange,
          after: one.next,
          limit: 1,
          search: { text: 'check', mode: 'prefix' },
        },
        ctx.settings,
      )
      expect(two.workflows.map((w) => w.id)).toEqual([(matches[1] as SeedWorkflow).id])

      const total = await ctx.read.readWorkflowList(
        ctx.url,
        {
          range: coreRange,
          after: null,
          limit: 5,
          totalRange: coreRange,
          search: { text: 'efun', mode: 'contains' },
        },
        ctx.settings,
      )
      expect(total.total).toEqual({
        count: core.filter((w) => containsMatches(w, 'efun')).length,
        capped: false,
      })
      const idTotal = await ctx.read.readWorkflowList(
        ctx.url,
        {
          range: coreRange,
          after: null,
          limit: 5,
          totalRange: coreRange,
          search: { text: `${f.p}-kid-1`, mode: 'prefix' },
        },
        ctx.settings,
      )
      expect(idTotal.total?.count).toBe(core.filter((w) => prefixMatches(w, `${f.p}-kid-1`)).length)

      const facet = await facetOf(ctx, 'status', {
        range: coreRange,
        filters: {},
        expanded: false,
        search: { text: 'efun', mode: 'contains' },
      })
      const counted = new Map<string | null, number>()
      for (const w of core.filter((row) => containsMatches(row, 'efun'))) {
        counted.set(w.status, (counted.get(w.status) ?? 0) + 1)
      }
      expect(new Map(facet.values.map((v) => [v.value, v.count]))).toEqual(counted)

      const target = f.id('ok1')
      const narrow = { fromMs: coreRange.fromMs + 2_500, toMs: coreRange.toMs }
      const outside = await ctx.read.listWorkflows(
        ctx.url,
        { range: narrow, after: null, limit: 200, search: { text: target, mode: 'prefix' } },
        ctx.settings,
      )
      expect(outside.workflows).toEqual([])
      const exact = await ctx.read.listWorkflows(
        ctx.url,
        {
          range: narrow,
          after: null,
          limit: 200,
          search: { text: target, mode: 'prefix', exactIdRange: coreRange },
        },
        ctx.settings,
      )
      expect(exact.workflows.map((w) => w.id)).toEqual([target])
      const counts = await ctx.read.readWorkflowList(
        ctx.url,
        {
          range: narrow,
          after: null,
          limit: 5,
          totalRange: narrow,
          search: { text: target, mode: 'prefix', exactIdRange: coreRange },
        },
        ctx.settings,
      )
      expect(counts.total).toEqual({ count: 1, capped: false })
      const exactFacet = await facetOf(ctx, 'status', {
        range: narrow,
        filters: {},
        expanded: false,
        search: { text: target, mode: 'prefix', exactIdRange: coreRange },
      })
      expect(exactFacet.values).toEqual([
        { value: seedOfId(f, target).status, count: 1, capped: false },
      ])
      expect(exactFacet.matched).toBe(1)

      const sorted = await ctx.read.listWorkflows(
        ctx.url,
        {
          range: coreRange,
          after: null,
          limit: 200,
          search: { text: 'check', mode: 'prefix' },
          order: { sort: { field: 'status', direction: 'asc' }, cap: 100, offset: 0 },
        },
        ctx.settings,
      )
      const pool = core.filter((w) => prefixMatches(w, 'check')).slice(0, 100)
      expect(sorted.workflows.map((w) => w.status)).toEqual(pool.map((w) => w.status).sort())
    },
  },
  {
    key: 'bounded',
    name: 'a list bounded by rows runs with every filter column, returns numbers, and equals the unbounded list when the bound covers the range',
    covers: ['list.filters', 'list.search-prefix', 'list.search-exact-id'],
    run: async (ctx: Ctx) => {
      const { f } = ctx
      const core = inCore(f)
      const wide = 1_000_000
      const columns: [keyof WorkflowFilters, (w: SeedWorkflow) => string | null][] = [
        ['name', (w) => w.name],
        ['status', (w) => w.status],
        ['queue', (w) => w.queue],
        ['executor', (w) => w.executor],
        ['applicationVersion', (w) => w.version],
        ['user', (w) => w.user],
        ['application', (w) => w.application],
      ]
      const list = (filters: WorkflowFilters, search: SearchScope | null, scan: number | null) =>
        ctx.read.listWorkflows(
          ctx.url,
          { range: coreRange, after: null, limit: 200, filters, search, scan },
          ctx.settings,
        )
      const searches: (SearchScope | null)[] = [null, { text: 'check', mode: 'prefix' }]
      for (const [field, pick] of columns) {
        const value = core.map(pick).find((v) => v !== null)
        expect(value, `a ${field} value in the fixture`).toBeDefined()
        const filters: WorkflowFilters = { [field]: [value as string] }
        for (const search of searches) {
          const label = `${field} ${search === null ? 'without search' : 'with search'}`
          const bounded = await list(filters, search, wide)
          const unbounded = await list(filters, search, null)
          expect(
            bounded.workflows.map((w) => w.id),
            label,
          ).toEqual(unbounded.workflows.map((w) => w.id))
          for (const w of bounded.workflows) {
            expect(typeof w.recoveryAttempts, label).toBe('number')
          }
        }
        const sortedBy = (scan: number | null) =>
          ctx.read.listWorkflows(
            ctx.url,
            {
              range: coreRange,
              after: null,
              limit: 200,
              filters,
              order: { sort: { field: 'name', direction: 'asc' }, cap: 400, offset: 0 },
              scan,
            },
            ctx.settings,
          )
        const [boundedSort, plainSort] = [await sortedBy(wide), await sortedBy(null)]
        expect(
          boundedSort.workflows.map((w) => w.id),
          `${field} sorted`,
        ).toEqual(plainSort.workflows.map((w) => w.id))
      }
      const oracle = (bound: number, filters: WorkflowFilters, search: SearchScope | null) => {
        const passes = (w: SeedWorkflow) =>
          columns.every(([field, pick]) => {
            const chosen = filters[field]
            return chosen === undefined || chosen.length === 0 || chosen.includes(pick(w))
          })
        const hit =
          search?.mode === 'prefix' && search.exactIdRange !== undefined
            ? core.find((w) => w.id === search.text)
            : undefined
        const recent = core.filter((w) => w.id !== hit?.id).slice(0, bound)
        const own = recent.filter(
          (w) => passes(w) && (search === null || prefixMatches(w, search.text)),
        )
        return [...(hit !== undefined && passes(hit) ? [hit] : []), ...own].map((w) => w.id)
      }
      const oldest = core.at(-1) as SeedWorkflow
      const searchTexts: (SearchScope | null)[] = [
        null,
        { text: 'check', mode: 'prefix' },
        { text: `${f.p}-e`, mode: 'prefix' },
        { text: oldest.id, mode: 'prefix', exactIdRange: coreRange },
        { text: f.id('kid-1'), mode: 'prefix', exactIdRange: coreRange },
        { text: f.id('ok1'), mode: 'prefix', exactIdRange: coreRange },
      ]
      let countRuns = 0
      for (const bound of [4, 9]) {
        const pickOf = (pick: (w: SeedWorkflow) => string | null) =>
          core
            .slice(0, bound)
            .map(pick)
            .find((v) => v !== null)
        const filterSets: [string, WorkflowFilters][] = [['no filter', {}]]
        for (const [field, pick] of columns) {
          const value = pickOf(pick)
          if (value !== undefined && value !== null) {
            filterSets.push([field, { [field]: [value] }])
          }
        }
        const combined = (...fields: (keyof WorkflowFilters)[]): WorkflowFilters =>
          Object.fromEntries(
            fields.flatMap((field) => {
              const pick = columns.find(([name]) => name === field)?.[1]
              const value = pick === undefined ? undefined : pickOf(pick)
              return value === undefined || value === null ? [] : [[field, [value]]]
            }),
          )
        filterSets.push(
          ['name and status', combined('name', 'status')],
          ['user and queue', combined('user', 'queue')],
          ['status, name and executor', combined('status', 'name', 'executor')],
        )
        for (const [label, filters] of filterSets) {
          for (const search of searchTexts) {
            const where = `${label}, bound ${bound}, ${search === null ? 'no search' : `${search.text}${search.mode === 'prefix' && search.exactIdRange !== undefined ? ' (exact)' : ''}`}`
            const expected = oracle(bound, filters, search)
            const page = await ctx.read.readWorkflowList(
              ctx.url,
              {
                range: coreRange,
                after: null,
                limit: 1,
                totalRange: coreRange,
                filters,
                search,
                order: null,
                scan: bound,
              },
              ctx.settings,
            )
            expect(
              page.workflows.map((w) => w.id),
              where,
            ).toEqual(expected.slice(0, 1))
            expect(page.total, where).toEqual({ count: expected.length, capped: false })
            if (expected.length > 1) {
              countRuns += 1
            }
            const all = await list(filters, search, bound)
            expect(
              all.workflows.map((w) => w.id),
              where,
            ).toEqual(expected)
          }
        }
      }
      expect(countRuns, 'cases where the bounded count ran').toBeGreaterThan(20)
      const total = await ctx.read.readWorkflowList(
        ctx.url,
        {
          range: coreRange,
          after: null,
          limit: 1,
          totalRange: coreRange,
          filters: { user: ['alice'] },
          search: null,
          order: null,
          scan: wide,
        },
        ctx.settings,
      )
      expect(total.total?.count).toBe(core.filter((w) => w.user === 'alice').length)
      expect(await ctx.read.readScanProbe(ctx.url, coreRange, wide, ctx.settings)).toEqual({
        cut: false,
        since: null,
      })

      const small = 3
      const newest = core.slice(0, small)
      const hiddenBySmallBound = core.slice(small)
      expect(hiddenBySmallBound.length).toBeGreaterThan(0)
      const cut = await list({}, null, small)
      expect(cut.workflows.map((w) => w.id)).toEqual(newest.map((w) => w.id))
      expect(cut.nothingBeyond).toBe(true)
      const first = await ctx.read.listWorkflows(
        ctx.url,
        { range: coreRange, after: null, limit: 2, scan: small },
        ctx.settings,
      )
      expect(first.workflows.map((w) => w.id)).toEqual(newest.slice(0, 2).map((w) => w.id))
      expect(first.next).not.toBeNull()
      const second = await ctx.read.listWorkflows(
        ctx.url,
        { range: coreRange, after: first.next, limit: 2, scan: small },
        ctx.settings,
      )
      expect(second.workflows.map((w) => w.id)).toEqual(newest.slice(2).map((w) => w.id))
      expect(second.next).toBeNull()
      const counted = await ctx.read.readWorkflowList(
        ctx.url,
        {
          range: coreRange,
          after: null,
          limit: 1,
          totalRange: coreRange,
          filters: {},
          search: null,
          order: null,
          scan: small,
        },
        ctx.settings,
      )
      expect(counted.total).toEqual({ count: small, capped: false })
      expect(await ctx.read.readScanProbe(ctx.url, coreRange, small, ctx.settings)).toEqual({
        cut: true,
        since: newest[small - 1]?.createdAt,
      })
      expect(await ctx.read.readScanProbe(ctx.url, coreRange, core.length, ctx.settings)).toEqual({
        cut: false,
        since: null,
      })
      expect(
        await ctx.read.readScanProbe(ctx.url, coreRange, core.length - 1, ctx.settings),
      ).toMatchObject({ cut: true })
      const bulk = await ctx.read.readBulkMatches(
        ctx.url,
        { range: coreRange, filters: {}, search: null, cap: 100, scan: small },
        ctx.settings,
      )
      expect(bulk.targets.map((target) => target.id).sort()).toEqual(
        cut.workflows.map((w) => w.id).sort(),
      )
      const sortedCut = await ctx.read.listWorkflows(
        ctx.url,
        {
          range: coreRange,
          after: null,
          limit: 200,
          order: { sort: { field: 'name', direction: 'asc' }, cap: 400, offset: 0 },
          scan: small,
        },
        ctx.settings,
      )
      expect(sortedCut.workflows.map((w) => w.id).sort()).toEqual(newest.map((w) => w.id).sort())
    },
  },
]

function seedOfId(f: Fixture, id: string): SeedWorkflow {
  const found = f.workflows.find((w) => w.id === id)
  if (found === undefined) {
    throw new Error(`the fixture has no workflow ${id}`)
  }
  return found
}

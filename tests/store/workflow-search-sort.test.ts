import { afterAll, describe, expect, it } from 'vitest'
import type { WorkflowFilters } from '../../src/server/dbos/filters'
import { noPrefixCoverage } from '../../src/server/dbos/indexRecipes'
import {
  type SearchScope,
  searchWindow,
  type WorkflowSearch,
  type WorkflowSort,
} from '../../src/server/dbos/listOrder'
import {
  type Cursor,
  type FacetRead,
  type ReadSettings,
  readFacets,
  readScanProbe,
  readWorkflowList,
  type WorkflowSummary,
} from '../../src/server/dbos/read'
import { closeReadPools } from '../../src/server/dbos/session'
import {
  createDbosDatabase,
  type DbosDatabase,
  insertSteps,
  insertWorkflows,
  type NewWorkflow,
} from './dbos'

const settings: ReadSettings = { statementTimeoutMs: 10_000, poolSize: 5 }
const day = 86_400_000
const base = 1_800_000_000_000
const week = { fromMs: base, toMs: base + 7 * day }

const created: DbosDatabase[] = []

afterAll(async () => {
  await closeReadPools()
  await Promise.all(created.map((made) => made.drop()))
}, 240_000)

async function seeded(rows: NewWorkflow[], steps: Parameters<typeof insertSteps>[1] = []) {
  const db = await createDbosDatabase(132, { workflowTables: true })
  created.push(db)
  await db.admin(async (client) => {
    await insertWorkflows(client, rows)
    await insertSteps(client, steps)
  })
  const reader = await db.makeRole('read')
  return reader.url
}

type Read = {
  filters?: WorkflowFilters
  search?: SearchScope | null
  sort?: WorkflowSort | null
  cap?: number
  limit?: number
  range?: { fromMs: number; toMs: number }
}

async function pages(url: string, options: Read): Promise<WorkflowSummary[][]> {
  const out: WorkflowSummary[][] = []
  let offset = 0
  for (let guard = 0; guard < 50; guard += 1) {
    const page = await readWorkflowList(
      url,
      {
        range: options.range ?? week,
        after: null,
        limit: options.limit ?? 200,
        totalRange: null,
        filters: options.filters ?? {},
        search: options.search ?? null,
        order:
          options.sort === undefined || options.sort === null
            ? null
            : { sort: options.sort, cap: options.cap ?? 10_000, offset },
      },
      settings,
    )
    out.push(page.workflows)
    if (page.nextOffset === null) {
      return out
    }
    offset = page.nextOffset
  }
  throw new Error('the list did not end')
}

async function ids(url: string, options: Read): Promise<string[]> {
  return (await pages(url, options)).flat().map((workflow) => workflow.id)
}

function row(n: number, rest: Partial<NewWorkflow> = {}): NewWorkflow {
  return { id: `w${String(n).padStart(4, '0')}`, createdAt: base + 10 + n * 1_000, ...rest }
}

describe('sorting inside the row cap', () => {
  const total = 60
  const cap = 25
  const rows = Array.from({ length: total }, (_, i) =>
    row(i + 1, { name: i < 35 ? `aaa-old-${String(i).padStart(2, '0')}` : `zzz-new-${i}` }),
  )

  it('sorts only the newest rows of the cap, never the older ones that would sort first', async () => {
    const url = await seeded(rows)
    const sorted = await ids(url, {
      sort: { field: 'name', direction: 'asc' },
      cap,
      limit: 10,
    })
    const newest = rows
      .slice(-cap)
      .map((r) => r.id)
      .sort()
    expect([...sorted].sort()).toEqual(newest)
    expect(sorted).toHaveLength(cap)
    expect(sorted.every((id) => Number(id.slice(1)) > total - cap)).toBe(true)
  })

  it('pages through the capped window and ends exactly at the cap', async () => {
    const url = await seeded(rows)
    const out = await pages(url, { sort: { field: 'name', direction: 'desc' }, cap, limit: 10 })
    expect(out.map((page) => page.length)).toEqual([10, 10, 5])
    const names = out.flat().map((workflow) => workflow.name)
    expect(names).toEqual([...names].sort().reverse())
  })

  it('ends on the first page when fewer rows match than the cap', async () => {
    const url = await seeded(rows.slice(0, 5))
    const out = await pages(url, { sort: { field: 'name', direction: 'asc' }, cap, limit: 10 })
    expect(out.map((page) => page.length)).toEqual([5])
  })

  it('applies the filters and the search before taking the cap', async () => {
    const url = await seeded(
      rows.map((r, i) => ({ ...r, status: i % 2 === 0 ? 'ERROR' : 'SUCCESS' })),
    )
    const sorted = await ids(url, {
      filters: { status: ['ERROR'] },
      sort: { field: 'name', direction: 'asc' },
      cap: 10,
    })
    const newestErrors = rows
      .filter((_, i) => i % 2 === 0)
      .slice(-10)
      .map((r) => r.id)
    expect([...sorted].sort()).toEqual([...newestErrors].sort())
  })

  it('stays out of the cap when no sort is asked for', async () => {
    const url = await seeded(rows)
    const newestFirst = await ids(url, { limit: 200 })
    expect(newestFirst).toHaveLength(total)
    expect(newestFirst[0]).toBe(rows.at(-1)?.id)
  })
})

describe('sort columns', () => {
  const rows: NewWorkflow[] = [
    row(1, {
      status: 'SUCCESS',
      queue: 'slow',
      startedAt: base + 1_010,
      completedAt: base + 1_510,
    }),
    row(2, {
      status: 'ERROR',
      queue: 'fast',
      startedAt: base + 2_010,
      completedAt: base + 2_110,
    }),
    row(3, { status: 'PENDING', queue: null, startedAt: base + 3_010, completedAt: null }),
    row(4, {
      status: 'CANCELLED',
      queue: 'fast',
      startedAt: base + 4_010,
      completedAt: base + 9_010,
    }),
  ]
  const steps = [
    { workflowId: 'w0001', functionId: 1, startedAt: base, completedAt: base + 1 },
    { workflowId: 'w0001', functionId: 2, startedAt: base, completedAt: base + 1 },
    { workflowId: 'w0001', functionId: 3, startedAt: base, completedAt: base + 1 },
    { workflowId: 'w0002', functionId: 1, startedAt: base, completedAt: base + 1 },
  ]

  async function order(field: WorkflowSort['field'], direction: WorkflowSort['direction']) {
    const url = await seeded(rows, steps)
    return ids(url, { sort: { field, direction } })
  }

  it('sorts by status', async () => {
    expect(await order('status', 'asc')).toEqual(['w0004', 'w0002', 'w0003', 'w0001'])
    expect(await order('status', 'desc')).toEqual(['w0001', 'w0003', 'w0002', 'w0004'])
  })

  it('sorts by queue and keeps the workflows with no queue last in both directions', async () => {
    const asc = await order('queue', 'asc')
    expect(asc.at(-1)).toBe('w0003')
    expect(asc.slice(0, 2)).toEqual(['w0002', 'w0004'])
    const desc = await order('queue', 'desc')
    expect(desc.at(-1)).toBe('w0003')
    expect(desc[0]).toBe('w0001')
  })

  it('sorts by duration and keeps the unfinished workflows last in both directions', async () => {
    expect(await order('duration', 'desc')).toEqual(['w0004', 'w0001', 'w0002', 'w0003'])
    expect(await order('duration', 'asc')).toEqual(['w0002', 'w0001', 'w0004', 'w0003'])
  })

  it('sorts by step count, counting workflows with no steps as zero', async () => {
    expect(await order('steps', 'desc')).toEqual(['w0001', 'w0002', 'w0003', 'w0004'])
    expect(await order('steps', 'asc')).toEqual(['w0003', 'w0004', 'w0002', 'w0001'])
  })

  it('measures a workflow that never recorded a start from its creation time', async () => {
    const url = await seeded([
      row(1, { startedAt: null, completedAt: base + 10 + 1_000 + 300 }),
      row(2, { startedAt: base + 2_010, completedAt: base + 2_010 + 100 }),
    ])
    expect(await ids(url, { sort: { field: 'duration', direction: 'desc' } })).toEqual([
      'w0001',
      'w0002',
    ])
    expect(await ids(url, { sort: { field: 'duration', direction: 'asc' } })).toEqual([
      'w0002',
      'w0001',
    ])
  })

  it('carries the step bars of the sorted rows', async () => {
    const url = await seeded(rows, steps)
    const [first] = await pages(url, { sort: { field: 'steps', direction: 'desc' } })
    expect(first?.[0]?.bars.reduce((sum, bar) => sum + bar.steps, 0)).toBe(3)
  })
})

describe('prefix search', () => {
  const rows: NewWorkflow[] = [
    row(1, { name: 'pay-in', createdAt: base + 10 }),
    row(2, { name: 'pay-out', createdAt: base + 2 * day }),
    row(3, { name: 'payroll', createdAt: base + 6 * day }),
    row(4, { name: 'repay', createdAt: base + 3 * day }),
    row(5, { name: 'checkout', createdAt: base + 4 * day }),
    { id: 'pay-by-id', name: 'other', createdAt: base + 5 * day },
    { id: 'zpay-id', name: 'other', createdAt: base + 5 * day + 1 },
    row(8, { name: 'Pay-case', createdAt: base + 5 * day + 2 }),
    row(9, { name: '50%_off', createdAt: base + 5 * day + 3 }),
    row(10, { name: '50xxoff', createdAt: base + 5 * day + 4 }),
    row(11, { name: 'dir\\sub', createdAt: base + 5 * day + 5 }),
  ]

  it('returns exactly the rows whose name or id starts with the text across seven days', async () => {
    const url = await seeded(rows)
    const found = await ids(url, { search: { text: 'pay', mode: 'prefix' } })
    expect([...found].sort()).toEqual(['pay-by-id', 'w0001', 'w0002', 'w0003'])
  })

  it('is case sensitive so an index on the start of a name could serve it', async () => {
    const url = await seeded(rows)
    expect(await ids(url, { search: { text: 'Pay', mode: 'prefix' } })).toEqual(['w0008'])
  })

  it('treats percent and underscore as the characters they are', async () => {
    const url = await seeded(rows)
    expect(await ids(url, { search: { text: '50%_', mode: 'prefix' } })).toEqual(['w0009'])
  })

  it('treats a backslash as a backslash', async () => {
    const url = await seeded(rows)
    expect(await ids(url, { search: { text: 'dir\\', mode: 'prefix' } })).toEqual(['w0011'])
  })

  it('lists a workflow once, newest first, when its name and its id both start with the text', async () => {
    const url = await seeded([
      { id: 'pay-both', name: 'pay-both', createdAt: base + 10 },
      { id: 'pay-id-only', name: 'other', createdAt: base + 11 },
      { id: 'zz', name: 'pay-name-only', createdAt: base + 12 },
      { id: 'skip', name: 'skip', createdAt: base + 13 },
    ])
    const search = { text: 'pay', mode: 'prefix' } as const
    expect(await ids(url, { search })).toEqual(['zz', 'pay-id-only', 'pay-both'])
    const page = await readWorkflowList(
      url,
      { range: week, after: null, limit: 2, totalRange: week, filters: {}, search, order: null },
      settings,
    )
    expect(page.workflows.map((workflow) => workflow.id)).toEqual(['zz', 'pay-id-only'])
    expect(page.next).not.toBeNull()
    expect(page.total).toEqual({ count: 3, capped: false })
    const rest = await readWorkflowList(
      url,
      {
        range: week,
        after: page.next,
        limit: 2,
        totalRange: null,
        filters: {},
        search,
        order: null,
      },
      settings,
    )
    expect(rest.workflows.map((workflow) => workflow.id)).toEqual(['pay-both'])
  })

  it('adds a complete id from the whole range to a search held to a shorter one', async () => {
    const url = await seeded(rows)
    const newest = { fromMs: base + 6 * day, toMs: base + 7 * day }
    const found = await ids(url, {
      range: newest,
      search: { text: 'pay-by-id', mode: 'prefix', exactIdRange: week },
    })
    expect(found).toEqual(['pay-by-id'])
    const partial = await ids(url, {
      range: newest,
      search: { text: 'pay', mode: 'prefix', exactIdRange: week },
    })
    expect(partial).toEqual(['w0003'])
  })

  it('counts a complete id from the whole range in the facets of a search held to a shorter one', async () => {
    const url = await seeded(rows)
    const newest = { fromMs: base + 6 * day, toMs: base + 7 * day }
    const search = { text: 'pay-by-id', mode: 'prefix', exactIdRange: week } as const
    const page = await readWorkflowList(
      url,
      {
        range: newest,
        after: null,
        limit: 200,
        totalRange: newest,
        filters: {},
        search,
        order: null,
      },
      settings,
    )
    expect(page.workflows.map((workflow) => workflow.id)).toEqual(['pay-by-id'])
    expect(page.total).toEqual({ count: 1, capped: false })
    const facets = await readFacets(
      url,
      { fields: ['name', 'status'], range: newest, filters: {}, expanded: [], search },
      settings,
    )
    expect(facets.name.values).toEqual([{ value: 'other', count: 1, capped: false }])
    expect(facets.status.values).toEqual([{ value: 'SUCCESS', count: 1, capped: false }])
    expect(facets.name.matched).toBe(1)
    const filtered = await readFacets(
      url,
      {
        fields: ['name', 'status'],
        range: newest,
        filters: { status: ['ERROR'] },
        expanded: [],
        search,
      },
      settings,
    )
    expect(filtered.name.values).toEqual([])
    expect(filtered.status.values).toEqual([{ value: 'SUCCESS', count: 1, capped: false }])
    expect(filtered.name.matched).toBe(0)
  })

  it('lists a workflow once when the exact id also lies in the shorter range', async () => {
    const url = await seeded(rows)
    const newest = { fromMs: base + 6 * day, toMs: base + 7 * day }
    const search = { text: 'w0003', mode: 'prefix', exactIdRange: week } as const
    expect(await ids(url, { range: newest, search })).toEqual(['w0003'])
    const page = await readWorkflowList(
      url,
      {
        range: newest,
        after: null,
        limit: 200,
        totalRange: newest,
        filters: {},
        search,
        order: null,
      },
      settings,
    )
    expect(page.total).toEqual({ count: 1, capped: false })
    const facet = (
      await readFacets(
        url,
        { fields: ['name'], range: newest, filters: {}, expanded: [], search },
        settings,
      )
    ).name
    expect(facet.values).toEqual([{ value: 'payroll', count: 1, capped: false }])
  })

  it('combines with a filter and with a sort', async () => {
    const url = await seeded(rows)
    expect(
      await ids(url, {
        search: { text: 'pay', mode: 'prefix' },
        filters: { name: ['payroll'] },
      }),
    ).toEqual(['w0003'])
    expect(
      await ids(url, {
        search: { text: 'pay-', mode: 'prefix' },
        sort: { field: 'name', direction: 'desc' },
      }),
    ).toEqual(['w0002', 'w0001', 'pay-by-id'])
  })

  it('counts and facets only the matching rows', async () => {
    const url = await seeded(rows)
    const search: WorkflowSearch = { text: 'pay', mode: 'prefix' }
    const page = await readWorkflowList(
      url,
      {
        range: week,
        after: null,
        limit: 200,
        totalRange: week,
        filters: {},
        search,
        order: null,
      },
      settings,
    )
    expect(page.total).toEqual({ count: 4, capped: false })
    const facet: FacetRead = (
      await readFacets(
        url,
        { fields: ['name'], range: week, filters: {}, expanded: [], search },
        settings,
      )
    ).name
    expect(Object.fromEntries(facet.values.map((v) => [v.value, v.count]))).toEqual({
      'pay-in': 1,
      'pay-out': 1,
      payroll: 1,
      other: 1,
    })
  })
})

describe('contains-search', () => {
  const hourRange = { fromMs: base, toMs: base + 3_600_000 }
  const rows: NewWorkflow[] = [
    row(1, { name: 'repay-card' }),
    row(2, { name: 'PAYROLL' }),
    row(3, { name: 'checkout' }),
    row(4, { name: 'a%b' }),
    row(5, { name: 'axxb' }),
    row(6, { name: 'dir\\sub' }),
  ]

  it('finds the text anywhere in a name, ignoring case', async () => {
    const url = await seeded(rows)
    expect(
      (await ids(url, { range: hourRange, search: { text: 'pay', mode: 'contains' } })).sort(),
    ).toEqual(['w0001', 'w0002'])
  })

  it('treats percent as the character it is', async () => {
    const url = await seeded(rows)
    expect(await ids(url, { range: hourRange, search: { text: '%', mode: 'contains' } })).toEqual([
      'w0004',
    ])
  })

  it('treats a backslash as a backslash', async () => {
    const url = await seeded(rows)
    expect(await ids(url, { range: hourRange, search: { text: '\\', mode: 'contains' } })).toEqual([
      'w0006',
    ])
  })

  it('does not match the workflow id', async () => {
    const url = await seeded(rows)
    expect(
      await ids(url, { range: hourRange, search: { text: 'w000', mode: 'contains' } }),
    ).toEqual([])
  })
})

describe('a complete workflow id with the prefix scan bounded by rows', () => {
  const long = { fromMs: base, toMs: base + 60 * day }
  const scan = 2
  const rows: NewWorkflow[] = [
    { id: 'single-old-id', createdAt: base + 2 * day, name: 'archive', status: 'SUCCESS' },
    { id: 'noise-1', createdAt: base + 30 * day, name: 'other-name' },
    { id: 'single-new-id', createdAt: long.toMs - 5_000, name: 'fresh', status: 'ERROR' },
    { id: 'noise-2', createdAt: long.toMs - 10_000, name: 'newer-name' },
  ]

  async function through(url: string, text: string, filters: WorkflowFilters = {}) {
    const window = searchWindow(long, { text, mode: 'prefix' }, noPrefixCoverage, false)
    expect(window.limited).toBe(true)
    const page = await readWorkflowList(
      url,
      {
        range: window.range,
        after: null,
        limit: 200,
        totalRange: window.range,
        filters,
        search: window.scope,
        order: null,
        scan,
      },
      settings,
    )
    const facets = await readFacets(
      url,
      {
        fields: ['name'],
        range: window.range,
        filters,
        expanded: [],
        search: window.scope,
        scanCap: scan,
      },
      settings,
    )
    return { page, facets }
  }

  it('finds an id older than the newest rows in the list, the total and the facets', async () => {
    const url = await seeded(rows)
    const { page, facets } = await through(url, 'single-old-id')
    expect(page.workflows.map((workflow) => workflow.id)).toEqual(['single-old-id'])
    expect(page.total).toEqual({ count: 1, capped: false })
    expect(facets.name.values).toEqual([{ value: 'archive', count: 1, capped: false }])
  })

  it('finds an id inside the newest rows once, and a partial id only inside the newest rows', async () => {
    const url = await seeded(rows)
    const inside = await through(url, 'single-new-id')
    expect(inside.page.workflows.map((workflow) => workflow.id)).toEqual(['single-new-id'])
    expect(inside.page.total).toEqual({ count: 1, capped: false })
    const partial = await through(url, 'single-')
    expect(partial.page.workflows.map((workflow) => workflow.id)).toEqual(['single-new-id'])
    expect(partial.page.total).toEqual({ count: 1, capped: false })
  })

  it('lists every prefix match beside a complete id, once, and applies the filters to the id too', async () => {
    const url = await seeded([
      ...rows,
      { id: 'order-10', createdAt: long.toMs - 1_000, name: 'checkout', status: 'ERROR' },
      { id: 'order-11', createdAt: long.toMs - 2_000, name: 'order-1-retry', status: 'ERROR' },
      { id: 'order-1', createdAt: long.toMs - 3_000, name: 'checkout', status: 'SUCCESS' },
    ])
    const all = await through(url, 'order-1')
    expect(all.page.workflows.map((workflow) => workflow.id).sort()).toEqual([
      'order-1',
      'order-10',
      'order-11',
    ])
    expect(all.page.total).toEqual({ count: 3, capped: false })
    expect(new Map(all.facets.name.values.map((entry) => [entry.value, entry.count]))).toEqual(
      new Map([
        ['checkout', 2],
        ['order-1-retry', 1],
      ]),
    )
    expect(all.facets.name.matched).toBe(3)
    expect(all.facets.name.scanSince).toBe(long.toMs - 2_000)
    const failed = await through(url, 'order-1', { status: ['ERROR'] })
    expect(failed.page.workflows.map((workflow) => workflow.id).sort()).toEqual([
      'order-10',
      'order-11',
    ])
    expect(failed.page.total).toEqual({ count: 2, capped: false })
    const miss = await through(url, 'order-1', { user: ['nobody'] })
    expect(miss.page.workflows).toEqual([])
  })

  it('shows a complete id first, once, above more newer matches than a page holds, and pages the rest newest first', async () => {
    const newer: NewWorkflow[] = Array.from({ length: 12 }, (_, index) => ({
      id: `order-1-${String(index).padStart(2, '0')}`,
      createdAt: long.toMs - 1_000 * (index + 1),
      name: 'checkout',
      status: 'SUCCESS',
    }))
    const url = await seeded([
      ...rows,
      { id: 'order-1', createdAt: base + 3 * day, name: 'checkout', status: 'SUCCESS' },
      ...newer,
    ])
    const window = searchWindow(long, { text: 'order-1', mode: 'prefix' }, noPrefixCoverage, false)
    const pageOf = (after: Cursor | null) =>
      readWorkflowList(
        url,
        {
          range: window.range,
          after,
          limit: 5,
          totalRange: after === null ? window.range : null,
          filters: {},
          search: window.scope,
          order: null,
          scan: 100,
        },
        settings,
      )
    const seen: string[] = []
    let after: Cursor | null = null
    let first: Awaited<ReturnType<typeof pageOf>> | null = null
    do {
      const page = await pageOf(after)
      first ??= page
      seen.push(...page.workflows.map((workflow) => workflow.id))
      after = page.next
    } while (after !== null)
    expect(seen[0]).toBe('order-1')
    expect(seen.slice(1)).toEqual(newer.map((workflow) => workflow.id))
    expect(new Set(seen).size).toBe(seen.length)
    expect(first?.total).toEqual({ count: 13, capped: false })
    expect(first?.workflows.map((workflow) => workflow.id)).toEqual([
      'order-1',
      ...newer.slice(0, 4).map((workflow) => workflow.id),
    ])
  })

  it('returns the restart count as a number from the bounded list', async () => {
    const url = await seeded(rows)
    const { page } = await through(url, 'single-new')
    expect(typeof page.workflows[0]?.recoveryAttempts).toBe('number')
  })
})

describe('every page of a row-bounded list reads the same window', () => {
  const scan = 5
  const at = (i: number) => week.toMs - (i + 1) * 1_000
  const tied = week.toMs - 5_000
  const names = ['echo', 'alpha', 'delta', 'bravo', 'golf', 'foxtrot', 'charlie', 'hotel']
  const rows: NewWorkflow[] = [
    ...[0, 1, 2, 3].map((i) => ({ id: `w-new-${i}`, createdAt: at(i), name: names[i] })),
    ...[0, 1, 2].map((i) => ({ id: `w-tied-${i}`, createdAt: tied, name: names[4 + i] })),
    ...[0, 1].map((i) => ({ id: `w-old-${i}`, createdAt: tied - 1_000 * (i + 1), name: 'zulu' })),
  ]

  async function started() {
    const db = await createDbosDatabase(132, { workflowTables: true })
    created.push(db)
    await db.admin((client) => insertWorkflows(client, rows))
    return { db, url: (await db.makeRole('read')).url }
  }

  async function since(url: string) {
    const probe = await readScanProbe(url, week, scan, settings)
    expect(probe.cut).toBe(true)
    return probe.since
  }

  function listing(url: string, win: number | null, extra: object = {}) {
    return readWorkflowList(
      url,
      { range: week, after: null, limit: 3, totalRange: null, scan, since: win, ...extra },
      settings,
    )
  }

  it('starts the window at the creation time of the last row it counts', async () => {
    const { url } = await started()
    expect(await since(url)).toBe(tied)
  })

  it('lists rows tied with the last counted row once and none older, by cursor', async () => {
    const { url } = await started()
    const win = await since(url)
    const seen: string[] = []
    let after: Cursor | null = null
    do {
      const page = await listing(url, win, { after })
      seen.push(...page.workflows.map((workflow) => workflow.id))
      after = page.next
    } while (after !== null)
    expect(new Set(seen).size).toBe(seen.length)
    expect(seen.sort()).toEqual(
      [...rows.filter((row) => row.createdAt >= tied).map((row) => row.id)].sort(),
    )
  })

  it('lists them once and none older when sorted, with offset paging', async () => {
    const { url } = await started()
    const win = await since(url)
    const sort: WorkflowSort = { field: 'name', direction: 'asc' }
    const seen: string[] = []
    for (let offset = 0; offset < 9; offset += 3) {
      const page = await listing(url, win, { order: { sort, cap: 100, offset } })
      seen.push(...page.workflows.map((workflow) => workflow.id))
    }
    expect(seen).toEqual([
      'w-new-1',
      'w-new-3',
      'w-tied-2',
      'w-new-2',
      'w-new-0',
      'w-tied-1',
      'w-tied-0',
    ])
  })

  it('does not skip rows that were in the window when others land inside it', async () => {
    const { db, url } = await started()
    const win = await since(url)
    const first = await listing(url, win, { limit: 2 })
    await db.admin((client) =>
      insertWorkflows(
        client,
        [0, 1, 2].map((i) => ({ id: `late-${i}`, createdAt: at(1) - 100 * (i + 1), name: 'job' })),
      ),
    )
    const seen = first.workflows.map((workflow) => workflow.id)
    let after = first.next
    while (after !== null) {
      const page = await listing(url, win, { after, limit: 2 })
      seen.push(...page.workflows.map((workflow) => workflow.id))
      after = page.next
    }
    expect(seen).toEqual(
      expect.arrayContaining(['w-new-3', 'w-tied-0', 'w-tied-1', 'w-tied-2', 'late-0']),
    )
    expect(seen.some((id) => id.startsWith('w-old'))).toBe(false)
    expect(new Set(seen).size).toBe(seen.length)
  })
})

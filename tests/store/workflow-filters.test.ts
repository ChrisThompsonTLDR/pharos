import { afterAll, describe, expect, it } from 'vitest'
import { type FilterField, filterFields, type WorkflowFilters } from '../../src/server/dbos/filters'
import {
  countCap,
  type FacetRead,
  facetExpandedLimit,
  facetTopLimit,
  type ReadSettings,
  readFacets,
  readWorkflowList,
} from '../../src/server/dbos/read'
import { closeReadPools } from '../../src/server/dbos/session'
import { createDbosDatabase, type DbosDatabase, insertWorkflows, type NewWorkflow } from './dbos'

const settings: ReadSettings = { statementTimeoutMs: 10_000, poolSize: 5 }
const base = 1_800_000_000_000
const range = { fromMs: base, toMs: base + 1_000_000 }

const created: DbosDatabase[] = []

afterAll(async () => {
  await closeReadPools()
  await Promise.all(created.map((made) => made.drop()))
}, 240_000)

async function seeded(rows: NewWorkflow[]) {
  const db = await createDbosDatabase(132, { workflowTables: true })
  created.push(db)
  await db.admin((client) => insertWorkflows(client, rows))
  const reader = await db.makeRole('read')
  return { db, url: reader.url }
}

type Out = Awaited<ReturnType<typeof read>>

async function read(url: string, filters: WorkflowFilters = {}, expand: FilterField[] = []) {
  const page = await readWorkflowList(
    url,
    { range, after: null, limit: 200, totalRange: range, filters },
    settings,
  )
  const facets: Record<FilterField, FacetRead> = await readFacets(
    url,
    { fields: filterFields, range, filters, expanded: expand },
    settings,
  )
  return { ...page, facets }
}

function counts(out: Out, field: FilterField): Record<string, number> {
  return Object.fromEntries(out.facets[field].values.map((v) => [v.value ?? '<null>', v.count]))
}

function row(n: number, rest: Partial<NewWorkflow> = {}): NewWorkflow {
  return { id: `w${String(n).padStart(4, '0')}`, createdAt: base + 10 + n, ...rest }
}

const mixed: NewWorkflow[] = [
  row(1, {
    status: 'SUCCESS',
    name: 'checkout',
    queue: 'fast',
    version: 'v1',
    executor: 'e1',
    user: 'ann',
  }),
  row(2, {
    status: 'ERROR',
    name: 'checkout',
    queue: 'fast',
    version: 'v2',
    executor: 'e1',
    user: 'bob',
  }),
  row(3, {
    status: 'ERROR',
    name: 'refund',
    queue: 'slow',
    version: 'v2',
    executor: 'e2',
    user: 'ann',
  }),
  row(4, {
    status: 'PENDING',
    name: 'refund',
    queue: null,
    version: 'v2',
    executor: 'e2',
    user: null,
  }),
  row(5, {
    status: 'SUCCESS',
    name: 'report',
    queue: 'slow',
    version: 'v1',
    executor: 'e3',
    user: 'bob',
    application: 'billing',
  }),
  { id: 'outside', createdAt: base - 5, status: 'ERROR', name: 'checkout', queue: 'fast' },
]

describe('facet counts', () => {
  it('count every value inside the range, leave out rows outside it and null values', async () => {
    const { url } = await seeded(mixed)
    const out = await read(url)
    expect(counts(out, 'status')).toEqual({ SUCCESS: 2, ERROR: 2, PENDING: 1 })
    expect(counts(out, 'name')).toEqual({ checkout: 2, refund: 2, report: 1 })
    expect(counts(out, 'queue')).toEqual({ fast: 2, slow: 2, '<null>': 1 })
    expect(counts(out, 'applicationVersion')).toEqual({ v1: 2, v2: 3 })
    expect(counts(out, 'executor')).toEqual({ e1: 2, e2: 2, e3: 1 })
    expect(counts(out, 'user')).toEqual({ ann: 2, bob: 2, '<null>': 1 })
    expect(counts(out, 'application')).toEqual({ shop: 4, billing: 1 })
    expect(out.total).toEqual({ count: 5, capped: false })
  })

  it('are ordered by count, largest first, then by value', async () => {
    const { url } = await seeded(mixed)
    const out = await read(url)
    expect(out.facets.status.values.map((v) => v.value)).toEqual(['ERROR', 'SUCCESS', 'PENDING'])
  })

  it('stop at 10,000 and say so, for one value, without capping the others', async () => {
    const { db, url } = await seeded([row(1, { name: 'small' })])
    await db.admin((client) =>
      client.query(
        `INSERT INTO dbos.workflow_status (workflow_uuid, status, name, created_at, updated_at)
         SELECT 'bulk-' || g, 'SUCCESS', 'bulk', $1::bigint + g, $1::bigint + g FROM generate_series(1, $2) AS g`,
        [base + 100, countCap + 1],
      ),
    )
    const out = await read(url)
    const names = out.facets.name.values
    expect(names.find((v) => v.value === 'bulk')).toEqual({
      value: 'bulk',
      count: countCap,
      capped: true,
    })
    expect(names.find((v) => v.value === 'small')).toEqual({
      value: 'small',
      count: 1,
      capped: false,
    })
    await db.admin((client) =>
      client.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = 'bulk-1'"),
    )
    const exact = await read(url)
    expect(exact.facets.name.values.find((v) => v.value === 'bulk')).toEqual({
      value: 'bulk',
      count: countCap,
      capped: false,
    })
  })
})

describe('filters', () => {
  it('match any of the values chosen in one facet', async () => {
    const { url } = await seeded(mixed)
    const out = await read(url, { status: ['ERROR', 'PENDING'] })
    expect(out.workflows.map((w) => w.id).sort()).toEqual(['w0002', 'w0003', 'w0004'])
    expect(out.total).toEqual({ count: 3, capped: false })
  })

  it('match all of the facets chosen, and move the list, the total and the other counts together', async () => {
    const { url } = await seeded(mixed)
    const out = await read(url, { status: ['ERROR', 'SUCCESS'], name: ['checkout', 'report'] })
    expect(out.workflows.map((w) => w.id).sort()).toEqual(['w0001', 'w0002', 'w0005'])
    expect(out.total).toEqual({ count: 3, capped: false })
    expect(counts(out, 'queue')).toEqual({ fast: 2, slow: 1 })
    expect(counts(out, 'user')).toEqual({ ann: 1, bob: 2 })
    expect(counts(out, 'executor')).toEqual({ e1: 2, e3: 1 })
  })

  it('count a facet with the other filters applied but not its own, so alternatives stay visible', async () => {
    const { url } = await seeded(mixed)
    const out = await read(url, { status: ['ERROR'], name: ['checkout'] })
    expect(counts(out, 'status')).toEqual({ SUCCESS: 1, ERROR: 1 })
    expect(counts(out, 'name')).toEqual({ checkout: 1, refund: 1 })
    expect(counts(out, 'queue')).toEqual({ fast: 1 })
  })

  it('filter on the application and on every other column', async () => {
    const { url } = await seeded(mixed)
    expect((await read(url, { application: ['billing'] })).workflows.map((w) => w.id)).toEqual([
      'w0005',
    ])
    expect((await read(url, { queue: ['slow'] })).total).toEqual({ count: 2, capped: false })
    expect((await read(url, { applicationVersion: ['v1'] })).total?.count).toBe(2)
    expect((await read(url, { executor: ['e2'] })).total?.count).toBe(2)
    expect((await read(url, { user: ['ann'] })).total?.count).toBe(2)
  })

  it('treat a value as a value, never as SQL', async () => {
    const hostile = `x'; DROP TABLE dbos.workflow_status; --`
    const { url } = await seeded([row(1, { name: hostile }), row(2, { name: 'plain' })])
    const out = await read(url, { name: [hostile] })
    expect(out.workflows.map((w) => w.id)).toEqual(['w0001'])
    expect(counts(out, 'name')).toEqual({ [hostile]: 1, plain: 1 })
  })

  it('keep paging with a cursor inside a filter', async () => {
    const { url } = await seeded(
      Array.from({ length: 6 }, (_, i) => row(i + 1, { name: i % 2 === 0 ? 'even' : 'odd' })),
    )
    const first = await readWorkflowList(
      url,
      { range, after: null, limit: 2, totalRange: null, filters: { name: ['even'] } },
      settings,
    )
    expect(first.workflows.map((w) => w.id)).toEqual(['w0005', 'w0003'])
    const second = await readWorkflowList(
      url,
      {
        range,
        after: first.next,
        limit: 2,
        totalRange: null,
        filters: { name: ['even'] },
      },
      settings,
    )
    expect(second.workflows.map((w) => w.id)).toEqual(['w0001'])
    expect(second.next).toBeNull()
  })
})

describe('the top 20 values of a facet', () => {
  const many = Array.from({ length: 25 }, (_, i) => i + 1).flatMap((n) =>
    Array.from({ length: 26 - n }, (_, k) =>
      row(n * 100 + k, { name: `name-${String(n).padStart(2, '0')}` }),
    ),
  )

  it('shows the 20 largest and says there are more, and the whole list when expanded', async () => {
    const { url } = await seeded(many)
    const top = await read(url)
    const names = top.facets.name
    expect(names.values).toHaveLength(facetTopLimit)
    expect(names.values[0]).toEqual({ value: 'name-01', count: 25, capped: false })
    expect(names.values.at(-1)?.value).toBe('name-20')
    expect(names.more).toBe(true)
    expect(top.facets.status.more).toBe(false)

    const all = await read(url, {}, ['name'])
    const expanded = all.facets.name
    expect(expanded.values).toHaveLength(25)
    expect(expanded.more).toBe(false)
    expect(all.facets.status.values).toHaveLength(1)
    expect(facetExpandedLimit).toBeGreaterThanOrEqual(25)
  })

  it('always includes a chosen value, even one outside the top 20', async () => {
    const { url } = await seeded(many)
    const out = await read(url, { name: ['name-25'] })
    const names = out.facets.name
    expect(names.values.map((v) => v.value)).toContain('name-25')
    expect(names.values.find((v) => v.value === 'name-25')?.count).toBe(1)
    expect(names.values.filter((v) => v.value !== 'name-25')).toHaveLength(facetTopLimit)
    expect(out.workflows.every((w) => w.name === 'name-25')).toBe(true)
  })
})

describe('the empty string and unset values, as the TypeScript SDK writes them', () => {
  const sdk: NewWorkflow[] = [
    row(1, { user: '', name: 'a' }),
    row(2, { user: '', name: 'b' }),
    row(3, { user: null, name: 'a' }),
    row(4, { user: 'ann', name: 'b' }),
  ]

  it('shows the empty string and null as values of their own, with their own counts', async () => {
    const { url } = await seeded(sdk)
    const out = await read(url)
    expect(counts(out, 'user')).toEqual({ '': 2, '<null>': 1, ann: 1 })
  })

  it('filters on the empty string only, on null only, and on either with a name', async () => {
    const { url } = await seeded(sdk)
    const empty = await read(url, { user: [''] })
    expect(empty.workflows.map((w) => w.id).sort()).toEqual(['w0001', 'w0002'])
    expect(empty.total).toEqual({ count: 2, capped: false })
    const unset = await read(url, { user: [null] })
    expect(unset.workflows.map((w) => w.id)).toEqual(['w0003'])
    const both = await read(url, { user: ['', null], name: ['a'] })
    expect(both.workflows.map((w) => w.id).sort()).toEqual(['w0001', 'w0003'])
    const mixedWithText = await read(url, { user: ['ann', null] })
    expect(mixedWithText.workflows.map((w) => w.id).sort()).toEqual(['w0003', 'w0004'])
  })

  it('counts the other facets and keeps a chosen empty or unset value in its own facet', async () => {
    const { url } = await seeded(sdk)
    const out = await read(url, { user: [''] })
    expect(counts(out, 'name')).toEqual({ a: 1, b: 1 })
    expect(counts(out, 'user')).toEqual({ '': 2, '<null>': 1, ann: 1 })
    const chosenNull = await read(url, { name: ['b'], user: [null] })
    expect(counts(chosenNull, 'user')).toEqual({ '': 1, ann: 1 })
    expect(chosenNull.workflows).toEqual([])
  })
})

describe('the scanned-row bound of a facet', () => {
  it('counts every row and says so when the range holds no more than the bound', async () => {
    const { url } = await seeded(mixed)
    const read1 = (
      await readFacets(
        url,
        { fields: ['status'], range, filters: {}, expanded: [], scanCap: 4 },
        settings,
      )
    ).status
    expect(read1.scanned).toBe(4)
    expect(read1.approximate).toBe(true)
    for (const scanCap of [5, 6]) {
      const roomy = (
        await readFacets(
          url,
          { fields: ['status'], range, filters: {}, expanded: [], scanCap },
          settings,
        )
      ).status
      expect(roomy.scanned, `bound ${scanCap}`).toBe(5)
      expect(roomy.matched, `bound ${scanCap}`).toBe(5)
      expect(roomy.approximate, `bound ${scanCap}`).toBe(false)
      expect(roomy.values.reduce((sum, v) => sum + v.count, 0)).toBe(5)
    }
  })

  it('applies the filters to the newest rows of the range and says how many of them match, so older matches are reported as not counted', async () => {
    const { url } = await seeded(
      Array.from({ length: 10 }, (_, i) => row(i + 1, { name: i < 6 ? 'old' : 'new' })),
    )
    const out = await readFacets(
      url,
      { fields: ['name', 'status'], range, filters: { name: ['old'] }, expanded: [], scanCap: 4 },
      settings,
    )
    expect(out.name.values).toEqual([{ value: 'new', count: 4, capped: false }])
    expect(out.status.values).toEqual([])
    expect(out.status.scanned).toBe(4)
    expect(out.status.matched).toBe(0)
    expect(out.status.approximate).toBe(true)
    const newest = await readFacets(
      url,
      { fields: ['status'], range, filters: { name: ['new'] }, expanded: [], scanCap: 4 },
      settings,
    )
    expect(newest.status.matched).toBe(4)
    expect(newest.status.values).toEqual([{ value: 'SUCCESS', count: 4, capped: false }])
  })

  it('covers the newest rows only when it stops at the bound', async () => {
    const { url } = await seeded(
      Array.from({ length: 10 }, (_, i) => row(i + 1, { name: i < 6 ? 'old' : 'new' })),
    )
    const out = (
      await readFacets(
        url,
        { fields: ['name'], range, filters: {}, expanded: [], scanCap: 4 },
        settings,
      )
    ).name
    expect(out.approximate).toBe(true)
    expect(out.values).toEqual([{ value: 'new', count: 4, capped: false }])
  })
})

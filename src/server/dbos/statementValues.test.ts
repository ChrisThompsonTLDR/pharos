import { describe, expect, it } from 'vitest'
import { type FilterField, filterFields, type WorkflowFilters } from './filters'
import { type SearchScope, type SortField, sortDirections, sortFields } from './listOrder'
import { allTime } from './range'
import {
  applicationsQuery,
  cappedCountQuery,
  durationsByNameQuery,
  facetsQuery,
  filterExtentQuery,
  listWorkflowsQuery,
  overviewCountsQuery,
  type Query,
  queueWaitQuery,
  rateBucketsQuery,
  sortedWorkflowsQuery,
  unreadableColumnsQuery,
  workflowDetailQuery,
  workflowStepsQuery,
} from './statements'

const sentinel = `⁣S'";--%_\\) OR 1=1`
const range = { fromMs: 1_700_000_000_000, toMs: 1_700_086_400_000 }

function everyFilter(): WorkflowFilters {
  return Object.fromEntries(filterFields.map((field) => [field, [sentinel, null]]))
}

const searches: (SearchScope | null)[] = [
  null,
  { text: sentinel, mode: 'prefix' },
  { text: sentinel, mode: 'contains' },
  { text: sentinel, mode: 'prefix', exactIdRange: range },
]

function placeholders(query: Query): number[] {
  return [...query.statement.text.matchAll(/\$([0-9]+)/g)].map((match) => Number(match[1]))
}

function expectBound(query: Query) {
  expect(query.statement.text).not.toContain(sentinel)
  expect(query.statement.text).not.toContain('S\'"')
  const used = new Set(placeholders(query))
  expect(Math.max(...used)).toBe(query.values.length)
  for (let index = 1; index <= query.values.length; index += 1) {
    expect(used.has(index)).toBe(true)
  }
}

describe('request values reach the DBOS database only as bound parameters', () => {
  it.each(searches)('lists, counts and facets with every filter and search %o', (search) => {
    const cursor = { createdAt: 1_700_000_000_000, workflowId: sentinel }
    expectBound(listWorkflowsQuery(range, null, 50, everyFilter(), search))
    expectBound(listWorkflowsQuery(range, cursor, 50, everyFilter(), search))
    expectBound(listWorkflowsQuery(range, null, 50, everyFilter(), search, 250_000))
    expectBound(listWorkflowsQuery(range, cursor, 50, everyFilter(), search, 250_000))
    expectBound(cappedCountQuery(range, 10_000, everyFilter(), search, 250_000))
    expectBound(cappedCountQuery(range, 10_000, everyFilter(), search))
    const every = filterFields.map((field) => ({ field, shown: 10 }))
    expectBound(facetsQuery(every, range, everyFilter(), 1000, 100_000, search))
    expectBound(applicationsQuery(range, 500, 1000, 100_000))
    expectBound(unreadableColumnsQuery(filterFields).query)
    for (const field of filterFields) {
      expectBound(facetsQuery([{ field, shown: 10 }], range, everyFilter(), 1000, 100_000, search))
    }
    for (const field of sortFields) {
      for (const direction of sortDirections) {
        expectBound(
          sortedWorkflowsQuery(
            range,
            { field, direction },
            10_000,
            0,
            50,
            everyFilter(),
            search,
            250_000,
          ),
        )
        expectBound(
          sortedWorkflowsQuery(range, { field, direction }, 10_000, 0, 50, everyFilter(), search),
        )
      }
    }
  })

  it('binds a workflow id in the detail and step reads', () => {
    expectBound(workflowDetailQuery(sentinel))
    expectBound(workflowStepsQuery(sentinel, null))
  })
})

describe('the facet statement', () => {
  it('refuses no field and a field twice', () => {
    expect(() => facetsQuery([], range, {}, 1000, 100_000)).toThrow(/each once/)
    expect(() =>
      facetsQuery(
        [
          { field: 'status', shown: 10 },
          { field: 'status', shown: 10 },
        ],
        range,
        {},
        1000,
        100_000,
      ),
    ).toThrow(/each once/)
  })

  it('reads the table once for every facet it counts', () => {
    const every = filterFields.map((field) => ({ field, shown: 10 }))
    const { statement } = facetsQuery(every, range, everyFilter(), 1000, 100_000)
    expect(statement.text.match(/dbos\.workflow_status/g)).toHaveLength(1)
  })

  it('adds one lookup of a complete workflow id, never a second scan of the range', () => {
    const every = filterFields.map((field) => ({ field, shown: 10 }))
    const exact = searches[3] ?? null
    const { statement } = facetsQuery(every, range, everyFilter(), 1000, 100_000, exact)
    expect(statement.text.match(/dbos\.workflow_status/g)).toHaveLength(2)
    expect(statement.text.match(/LIMIT \$4/g)).toHaveLength(1)
  })

  it('selects only the columns of the facets it counts', () => {
    const { statement } = facetsQuery([{ field: 'status', shown: 10 }], range, {}, 1000, 100_000)
    for (const column of ['authenticated_user', 'executor_id', 'application_name', 'queue_name']) {
      expect(statement.text).not.toContain(column)
    }
  })
})

describe('column and sort names come only from the fixed lists', () => {
  it.each(['constructor', '__proto__', 'toString', 'status; DROP TABLE x', 'unknown'])(
    'refuses the sort field %s instead of writing it into ORDER BY',
    (field) => {
      expect(() =>
        sortedWorkflowsQuery(range, { field: field as SortField, direction: 'asc' }, 10_000, 0, 50),
      ).toThrow(/unknown sort field/)
    },
  )

  it.each(['constructor', '__proto__', 'hasOwnProperty', 'unknown'])(
    'refuses the facet field %s instead of writing it into SELECT',
    (field) => {
      expect(() =>
        facetsQuery([{ field: field as FilterField, shown: 10 }], range, {}, 1000, 100_000),
      ).toThrow(/unknown filter field/)
    },
  )
})

describe('the row bound in the list, sorted and count statements', () => {
  const prefix = { text: 'ab', mode: 'prefix', exactIdRange: range } as const

  it('reads the newest rows of the range once, before any filter, and looks a complete id up first', () => {
    const list = listWorkflowsQuery(range, null, 50, { name: ['x'] }, prefix, 250_000)
    const text = list.statement.text
    expect(text).toContain('WITH exact AS MATERIALIZED')
    expect(text).not.toContain('NOT EXISTS')
    expect(text).toContain('AND workflow_uuid <> $')
    expect(text).toContain('recovery_attempts::int AS recovery_attempts')
    expect(text).toMatch(
      /ORDER BY created_at DESC, workflow_uuid DESC\s+LIMIT \$[0-9]+\) AS recent/,
    )
    expect(text).toContain('(name LIKE $')
    expect(list.values.at(-1)).toBe(250_000)
    expect(text).toContain('AS recent WHERE name = ANY')
  })

  it('bounds a filter with no search without a primary key lookup', () => {
    const list = listWorkflowsQuery(range, null, 50, { user: ['x'] }, null, 250_000)
    expect(list.statement.text).not.toContain('exact')
    expect(list.statement.text).toContain('AS recent WHERE authenticated_user = ANY')
    const count = cappedCountQuery(range, 10_000, { user: ['x'] }, null, 250_000)
    expect(count.statement.text).toContain('AS recent WHERE authenticated_user = ANY')
    expect(count.values.at(-1)).toBe(250_000)
  })

  it('leaves the statements unbounded when no scan is asked for', () => {
    const list = listWorkflowsQuery(range, null, 50, { user: ['x'] }, prefix)
    expect(list.statement.text).not.toContain('AS recent')
    expect(list.statement.text).not.toContain('WITH exact')
  })

  it('refuses a bound prefix search with no id range only in the exact form, not at all without one', () => {
    const bare = { text: 'ab', mode: 'prefix' } as const
    const list = listWorkflowsQuery(range, null, 50, {}, bare, 250_000)
    expect(list.statement.text).not.toContain('WITH exact')
    expect(list.statement.text).toContain('(name LIKE $')
  })
})

describe('the row bound in the overview statements', () => {
  const queries = (scan: number) => [
    overviewCountsQuery(range, 51, scan),
    rateBucketsQuery(range, 700, scan),
    queueWaitQuery(range, 51, scan),
    durationsByNameQuery(range, 51, scan),
  ]

  it('reads the newest rows of the range once, in a fixed order, before aggregating', () => {
    for (const query of queries(250_000)) {
      expect(query.statement.text).toContain('ORDER BY created_at DESC, workflow_uuid DESC')
      expect(query.statement.text).toContain('LIMIT $4')
      expect(query.statement.text.match(/FROM dbos\.workflow_status/g)).toHaveLength(1)
      expect(query.values.at(-1)).toBe(250_000)
      expectBound(query)
    }
  })

  it('refuses a bound that is not a positive whole number', () => {
    for (const scan of [0, -1, 1.5, Number.NaN]) {
      expect(() => queries(scan)).toThrow(RangeError)
    }
  })
})

describe('the per-value index scans of a list whose filters have a recipe index', () => {
  it('drives the list from one ordered scan per value of the first indexed filter', () => {
    const list = listWorkflowsQuery(range, null, 50, { name: ['a', 'b'], status: ['ERROR'] })
    const text = list.statement.text
    expect(text).toContain('FROM unnest($4::text[]) AS v(val)')
    expect(text).toContain('CROSS JOIN LATERAL')
    expect(text).toContain('(name, created_at) >= (v.val, $1::bigint)')
    expect(text).toContain('(name, created_at) < (v.val, $2::bigint)')
    expect(text).toContain('ORDER BY name, created_at DESC, workflow_uuid DESC')
    expect(text).not.toContain('name = ANY')
    expect(text).toContain('status = ANY($3::text[])')
    expect(text).toMatch(/workflow_uuid DESC\s+LIMIT \$5\) AS m/)
    expect(list.values).toEqual([range.fromMs, range.toMs, ['ERROR'], ['a', 'b'], 50])
  })

  it('bounds the scan by the cursor time on a later page, and by no time without a range', () => {
    const cursor = { createdAt: range.fromMs + 5, workflowId: 'w' }
    const later = listWorkflowsQuery(range, cursor, 50, { name: ['a'] }).statement.text
    expect(later).toContain('(name, created_at) <= (v.val, $4::bigint)')
    const open = listWorkflowsQuery(allTime, null, 50, { name: ['a'] })
    expect(open.statement.text).toContain('9223372036854775807::bigint')
  })

  it('adds an arm for the unset value', () => {
    const text = listWorkflowsQuery(range, null, 50, { executor: ['x', null] }).statement.text
    expect(text).toContain('(executor_id, created_at) >= (v.val')
    expect(text).toContain('executor_id IS NULL')
    expect(text).toContain('UNION ALL')
  })

  it('picks the driver in a fixed order and keeps the other filters as conditions', () => {
    const text = listWorkflowsQuery(range, null, 50, {
      user: ['u'],
      executor: ['e'],
      applicationVersion: ['v'],
    }).statement.text
    expect(text).toContain('(executor_id, created_at) >= (v.val')
    expect(text).toContain('application_version = ANY')
    expect(text).toContain('authenticated_user = ANY')
  })

  it('keeps the exact-id arm on the plain filter', () => {
    const prefix = { text: 'ab', mode: 'prefix', exactIdRange: range } as const
    const text = listWorkflowsQuery(range, null, 50, { name: ['x'] }, prefix).statement.text
    expect(text).toContain('(name, created_at) >= (v.val')
    expect(text).toMatch(/workflow_uuid = \$[0-9]+ AND created_at >= .*name = ANY/s)
  })

  it('sorts the same way and leaves the bounded statement and the count unchanged', () => {
    const sorted = sortedWorkflowsQuery(range, { field: 'name', direction: 'asc' }, 10_000, 0, 50, {
      name: ['x'],
    })
    expect(sorted.statement.text).toContain('(name, created_at) >= (v.val')
    const bounded = listWorkflowsQuery(range, null, 50, { name: ['x'] }, null, 50_000)
    expect(bounded.statement.text).toContain('name = ANY')
    expect(bounded.statement.text).not.toContain('unnest')
    expect(sorted.statement.orderedScan).toBe(true)
    expect(bounded.statement.orderedScan).toBe(false)
  })

  it('counts through the same per-value scans, newest first, and asks for no bitmap scan', () => {
    const count = cappedCountQuery(range, 10_000, { name: ['x', 'y'], status: ['ERROR'] })
    const text = count.statement.text
    expect(text).toContain('FROM unnest(')
    expect(text).toContain('(name, created_at) >= (v.val')
    expect(text).not.toContain('name = ANY')
    expect(text).toContain('status = ANY(')
    expect(text).toMatch(/count\(\*\)::int AS total/)
    expect(text).not.toMatch(/AS driven\s+ORDER BY/)
    expect(text).toMatch(/AS driven\s+LIMIT \$3/)
    expect(count.statement.orderedScan).toBe(true)
    expect(count.values.slice(0, 3)).toEqual([range.fromMs, range.toMs, 10_001])
    const bounded = cappedCountQuery(range, 10_000, { name: ['x'] }, null, 50_000)
    expect(bounded.statement.orderedScan).toBe(false)
    const plain = cappedCountQuery(range, 10_000, { status: ['ERROR'] })
    expect(plain.statement.orderedScan).toBe(false)
  })

  it('leaves an indexed filter to the planner, bitmap scans on, beside a search the trigram index serves', () => {
    const filters = { name: ['x'] }
    const contains = { text: 'pay', mode: 'contains' } as const
    const served = { ...contains, trigram: true } as const
    const queriesOf = (search: typeof contains | typeof served) => [
      listWorkflowsQuery(range, null, 50, filters, search),
      sortedWorkflowsQuery(
        range,
        { field: 'name', direction: 'asc' },
        10_000,
        0,
        50,
        filters,
        search,
      ),
      cappedCountQuery(range, 10_000, filters, search),
    ]
    for (const query of queriesOf(served)) {
      expect(query.statement.orderedScan).toBe(false)
      expect(query.statement.text).toContain('name = ANY(')
      expect(query.statement.text).toContain('name ILIKE')
      expect(query.statement.text).not.toContain('unnest')
    }
    for (const query of queriesOf(contains)) {
      expect(query.statement.orderedScan).toBe(true)
    }
  })

  it('does not use a per-value scan without an indexed filter', () => {
    const text = listWorkflowsQuery(range, null, 50, { status: ['ERROR'] }).statement.text
    expect(text).not.toContain('unnest')
  })
})

describe('the extent of an indexed filter and the count that uses it', () => {
  it('reads the first and last row of each value from the recipe index, bitmap scans off', () => {
    const query = filterExtentQuery(range, 'applicationVersion', ['v1', 'v2'])
    const text = query.statement.text
    expect(text).toContain('FROM unnest($3::text[]) AS v(val)')
    expect(text).toContain('(application_version, created_at) >= (v.val, $1::bigint)')
    expect(text).toContain('ORDER BY application_version DESC, created_at ASC')
    expect(text).toContain('ORDER BY application_version, created_at DESC')
    expect(query.statement.orderedScan).toBe(true)
    expect(query.values).toEqual([range.fromMs, range.toMs, ['v1', 'v2']])
    expect(placeholders(query).every((at) => at <= 3)).toBe(true)
  })

  it('counts through the plain statement, with bitmap scans, when other filters are present', () => {
    const several = cappedCountQuery(
      range,
      10_000,
      { name: ['x'], status: ['ERROR'] },
      null,
      null,
      false,
    )
    expect(several.statement.text).toContain('name = ANY(')
    expect(several.statement.text).not.toContain('unnest')
    expect(several.statement.orderedScan).toBe(false)
    const one = cappedCountQuery(range, 10_000, { name: ['x'] })
    expect(one.statement.text).toContain('unnest(')
    expect(one.statement.orderedScan).toBe(true)
  })
})

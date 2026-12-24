import { describe, expect, it } from 'vitest'
import type { SearchScope } from './listOrder'
import {
  cappedCountQuery,
  facetsQuery,
  listWorkflowsQuery,
  sortedWorkflowsQuery,
} from './statements'

const range = { fromMs: 1_700_000_000_000, toMs: 1_700_086_400_000 }
const sort = { field: 'name', direction: 'desc' } as const

describe('the LIKE escape character', () => {
  const searches: SearchScope[] = [
    { text: 'a_b%c\\d', mode: 'contains' },
    { text: 'ab', mode: 'prefix' },
    { text: 'ab', mode: 'prefix', exactIdRange: range },
  ]

  it.each(searches)(
    'is written out after every LIKE and ILIKE in every search statement (%o)',
    (search) => {
      const statements = [
        listWorkflowsQuery(range, null, 50, {}, search),
        listWorkflowsQuery(range, null, 50, {}, search, 250_000),
        sortedWorkflowsQuery(range, sort, 10_000, 0, 50, {}, search),
        sortedWorkflowsQuery(range, sort, 10_000, 0, 50, {}, search, 250_000),
        cappedCountQuery(range, 10_000, {}, search),
        cappedCountQuery(range, 10_000, {}, search, 250_000),
        facetsQuery([{ field: 'name', shown: 10 }], range, {}, 10_000, 50_000, search),
      ].map((query) => query.statement.text)
      for (const text of statements) {
        const likes = text.match(/\bI?LIKE \$\d+/g) ?? []
        expect(likes.length).toBeGreaterThan(0)
        const escaped = text.match(/\bI?LIKE \$\d+ ESCAPE '\\'/g) ?? []
        expect(escaped).toHaveLength(likes.length)
      }
    },
  )
})

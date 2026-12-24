import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { invalidateRelated } from './relatedQueries'

describe('invalidateRelated', () => {
  it('marks the children, forks and lineage of every workflow stale and leaves other reads alone', async () => {
    const client = new QueryClient()
    const keys = [
      ['workflow-children', 'c1', 'parent'],
      ['workflow-forks', 'c1', 'source'],
      ['workflow-lineage', 'c1', 'child'],
      ['workflow-detail', 'c1', 'parent'],
    ]
    for (const key of keys) {
      client.setQueryData(key, { cached: true })
    }
    await invalidateRelated(client)
    const stale = keys.map((key) => client.getQueryState(key)?.isInvalidated)
    expect(stale).toEqual([true, true, true, false])
  })
})

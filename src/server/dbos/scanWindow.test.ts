import { describe, expect, it } from 'vitest'
import { listWorkflowsQuery, scanWindowSlack, sortedWorkflowsQuery } from './statements'

const range = { fromMs: 1_700_000_000_000, toMs: 1_700_086_400_000 }
const after = { createdAt: 1_700_000_500_000, workflowId: 'wf-9' }
const scan = 250_000
const since = 1_700_000_100_000

function placeholders(text: string): number[] {
  return [...text.matchAll(/\$(\d+)/g)].map((found) => Number(found[1]))
}

function usesEveryValue(query: { statement: { text: string }; values: unknown[] }) {
  const used = new Set(placeholders(query.statement.text))
  return query.values.every((_, i) => used.has(i + 1)) && Math.max(...used) === query.values.length
}

describe('a later page of a bounded list', () => {
  const first = listWorkflowsQuery(range, null, 51, {}, null, scan)
  const later = listWorkflowsQuery(range, after, 51, {}, null, scan, since)

  it('keeps the statement of the first page when no boundary is carried', () => {
    expect(first.values.at(-1)).toBe(scan)
    expect(first.statement.text).not.toMatch(/created_at >= \$\d+::bigint/)
    expect(usesEveryValue(first)).toBe(true)
  })

  it('reads from the boundary the first page reported instead of re-deriving it from a row count', () => {
    expect(later.values.slice(-2)).toEqual([scan * scanWindowSlack, since])
    expect(later.statement.text).toMatch(/created_at >= \$\d+::bigint/)
    expect(usesEveryValue(later)).toBe(true)
  })

  it('stays bounded by rows, and still orders newest first before it cuts', () => {
    expect(later.statement.text).toMatch(
      /ORDER BY created_at DESC, workflow_uuid DESC\s+LIMIT \$\d+/,
    )
  })

  it('reads the whole range, within the row bound, when the first page saw nothing cut', () => {
    const uncut = listWorkflowsQuery(range, after, 51, {}, null, scan, null)
    expect(uncut.values.at(-1)).toBe(scan * scanWindowSlack)
    expect(uncut.statement.text).not.toMatch(/created_at >= \$\d+::bigint/)
    expect(usesEveryValue(uncut)).toBe(true)
  })

  it('does the same for a sorted list', () => {
    const sort = { field: 'name', direction: 'asc' } as const
    const sorted = sortedWorkflowsQuery(range, sort, 5_000, 50, 51, {}, null, scan, since)
    expect(sorted.values.slice(-2)).toEqual([scan * scanWindowSlack, since])
    expect(sorted.statement.text).toMatch(/created_at >= \$\d+::bigint/)
    expect(usesEveryValue(sorted)).toBe(true)
  })

  it('ignores a boundary when the list is not bounded', () => {
    const open = listWorkflowsQuery(range, after, 51, {}, null, null, since)
    expect(open.values).not.toContain(since)
    expect(open.statement.text).not.toMatch(/created_at >= \$\d+::bigint/)
  })
})

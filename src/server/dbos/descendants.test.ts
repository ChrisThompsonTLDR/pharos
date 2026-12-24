import { describe, expect, it } from 'vitest'
import { descendantDepthCap, descendantsQuery } from './statements'

describe('the descendants statement', () => {
  it('walks one level past the cap so a tree of exactly the cap is told apart from a deeper one', () => {
    expect(descendantsQuery('wf', 10).values).toEqual(['wf', 10, descendantDepthCap + 1])
  })

  it('does not hash its rows, because the depth already makes each one distinct', () => {
    const statement = descendantsQuery('wf', 10).statement.text
    expect(statement).toContain('UNION ALL')
    expect(statement.replaceAll('UNION ALL', '')).not.toContain('UNION')
  })
})

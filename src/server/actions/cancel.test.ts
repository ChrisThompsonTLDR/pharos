import { describe, expect, it } from 'vitest'
import { scopeOf } from './cancel'

describe('the scope of a single-workflow confirmation', () => {
  it('does not depend on the order of the ids', () => {
    expect(scopeOf('1', ['a', 'b'])).toBe(scopeOf('1', ['b', 'a']))
  })

  it('differs between connections that hold the same workflows', () => {
    expect(scopeOf('1', ['sched-1', 'RUNNING'])).not.toBe(scopeOf('2', ['sched-1', 'RUNNING']))
  })
})

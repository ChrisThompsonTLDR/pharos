import { describe, expect, it } from 'vitest'
import { scanBoundWords } from './filters'
import { noPrefixCoverage } from './indexRecipes'
import {
  containsLimitMessage,
  containsLimitMs,
  containsLimitWords,
  containsRefusal,
  defaultDirection,
  likePattern,
  prefixLimitMessage,
  searchWindow,
  sortCapFor,
  sortedWithinMessage,
  stepsSortCap,
} from './listOrder'

const hour = 3_600_000

describe('the contains-search limit', () => {
  it('words the limit from the constant', () => {
    expect(containsLimitWords).toBe(`${containsLimitMs / hour} hour`)
    expect(containsLimitMessage()).toContain(`last ${containsLimitWords}`)
    expect(containsLimitMessage()).toContain(`range of ${containsLimitWords} or less`)
  })

  it('refuses a range longer than one hour while contains-search is on', () => {
    const refusal = containsRefusal(
      { fromMs: 0, toMs: hour + 1 },
      { text: 'pay', mode: 'contains' },
    )
    expect(refusal).toBe(containsLimitMessage())
    expect(refusal).toMatch(/1 hour/)
    expect(refusal).toMatch(/index/)
  })

  it('accepts exactly one hour and anything shorter', () => {
    const search = { text: 'pay', mode: 'contains' } as const
    expect(containsRefusal({ fromMs: 0, toMs: hour }, search)).toBeNull()
    expect(containsRefusal({ fromMs: 5, toMs: 6 }, search)).toBeNull()
  })

  it('never limits prefix search or an absent search', () => {
    const week = { fromMs: 0, toMs: 7 * 24 * hour }
    expect(containsRefusal(week, { text: 'pay', mode: 'prefix' })).toBeNull()
    expect(containsRefusal(week, null)).toBeNull()
  })
})

describe('the search pattern', () => {
  it('anchors a prefix at the start only', () => {
    expect(likePattern({ text: 'pay', mode: 'prefix' })).toBe('pay%')
  })

  it('wraps a contains-search on both sides', () => {
    expect(likePattern({ text: 'pay', mode: 'contains' })).toBe('%pay%')
  })

  it('escapes the characters LIKE treats as wildcards', () => {
    expect(likePattern({ text: '50%_off\\', mode: 'prefix' })).toBe('50\\%\\_off\\\\%')
  })
})

describe('the sort', () => {
  it('starts text columns ascending and measures descending', () => {
    expect(defaultDirection('name')).toBe('asc')
    expect(defaultDirection('status')).toBe('asc')
    expect(defaultDirection('queue')).toBe('asc')
    expect(defaultDirection('duration')).toBe('desc')
    expect(defaultDirection('steps')).toBe('desc')
  })

  it('says what a sort covers, with the configured cap', () => {
    expect(sortedWithinMessage(10_000)).toBe('Sorted within the newest 10,000 matching workflows.')
    expect(sortedWithinMessage(25)).toBe('Sorted within the newest 25 matching workflows.')
  })

  it('caps the step count sort at 1,000 rows or the configured cap when that is lower', () => {
    expect(stepsSortCap).toBe(1_000)
    expect(sortCapFor('steps', 10_000)).toBe(1_000)
    expect(sortCapFor('steps', 100_000)).toBe(1_000)
    expect(sortCapFor('steps', 60)).toBe(60)
    expect(sortCapFor('name', 10_000)).toBe(10_000)
    expect(sortCapFor('duration', 100_000)).toBe(100_000)
  })

  it('says in words why the step count sort covers fewer workflows', () => {
    const message = sortedWithinMessage(1_000, 'steps')
    expect(message).toContain('Sorted within the newest 1,000 matching workflows.')
    expect(message).toMatch(/counts the steps of every workflow/)
    expect(message).toMatch(/Narrow the range or add a filter/)
    expect(sortedWithinMessage(1_000, 'name')).toBe(
      'Sorted within the newest 1,000 matching workflows.',
    )
  })
})

describe('the prefix search bound', () => {
  const day = 86_400_000
  const hour = 3_600_000
  const week = { fromMs: 0, toMs: 7 * day }
  const prefix = { text: 'pay', mode: 'prefix' } as const

  it('bounds an unindexed prefix search by rows, never by hours, and reads a complete id over the whole range', () => {
    expect(searchWindow(week, prefix, noPrefixCoverage)).toEqual({
      range: week,
      scope: { ...prefix, exactIdRange: week },
      limited: true,
    })
    const short = { fromMs: 0, toMs: hour }
    expect(searchWindow(short, prefix, noPrefixCoverage).range).toEqual(short)
    expect(searchWindow(short, prefix, noPrefixCoverage).limited).toBe(true)
  })

  it('lifts the bound only when both the name and the id have a prefix index', () => {
    const both = { name: true, id: true }
    expect(searchWindow(week, prefix, both)).toEqual({ range: week, scope: prefix, limited: false })
    expect(searchWindow(week, prefix, { name: true, id: false }).limited).toBe(true)
    expect(searchWindow(week, prefix, { name: false, id: true }).limited).toBe(true)
  })

  it('does not bound any other search', () => {
    expect(searchWindow(week, null, noPrefixCoverage)).toEqual({
      range: week,
      scope: null,
      limited: false,
    })
    const contains = { text: 'pay', mode: 'contains' } as const
    expect(searchWindow(week, contains, noPrefixCoverage).limited).toBe(false)
  })

  it('says why and what lifts it, with the number of workflows from the constant', () => {
    const bound = { workflows: 250_000, since: null }
    const message = prefixLimitMessage(bound)
    expect(message).toContain(`covers only the ${scanBoundWords(bound)}`)
    expect(message).toMatch(/text_pattern_ops/)
    expect(message).toMatch(/index-recipes\.md/)
    expect(message).toMatch(/complete workflow id is found at any range/)
    expect(prefixLimitMessage({ workflows: 5, since: 1_800_000_000_000 })).toContain(
      'created since',
    )
  })

  it('says the range was read in full, and still names the missing index, when nothing was cut', () => {
    const message = prefixLimitMessage(null)
    expect(message).toContain('read in full for this range')
    expect(message).not.toContain('covers only')
    expect(message).toMatch(/text_pattern_ops/)
  })
})

import { describe, expect, it } from 'vitest'
import { InvalidFilterError } from './filterParams'
import { listEntries, parseListParams } from './listParams'

function parse(query: string) {
  return parseListParams(new URLSearchParams(query))
}

describe('search and sort in a request', () => {
  it('reads nothing when neither is given', () => {
    expect(parse('range=24h')).toEqual({ search: null, sort: null })
  })

  it('reads a prefix search by default and a contains-search when asked', () => {
    expect(parse('search=pay')).toEqual({ search: { text: 'pay', mode: 'prefix' }, sort: null })
    expect(parse('search=pay&match=contains').search).toEqual({ text: 'pay', mode: 'contains' })
  })

  it('reads a sort with its default direction or a given one', () => {
    expect(parse('sort=duration').sort).toEqual({ field: 'duration', direction: 'desc' })
    expect(parse('sort=name').sort).toEqual({ field: 'name', direction: 'asc' })
    expect(parse('sort=name&dir=desc').sort).toEqual({ field: 'name', direction: 'desc' })
  })

  it.each([
    ['an unknown sort column', 'sort=created'],
    ['an unknown direction', 'sort=name&dir=up'],
    ['a direction without a sort', 'dir=asc'],
    ['an unknown match mode', 'search=a&match=regex'],
    ['a match mode without a search', 'match=contains'],
    ['an empty search', 'search='],
    ['a control character', 'search=a%00b'],
    ['a search over 1,024 characters', `search=${'x'.repeat(1_025)}`],
    ['two searches', 'search=a&search=b'],
  ])('refuses %s', (_, query) => {
    expect(() => parse(query)).toThrow(InvalidFilterError)
  })

  it('writes back the parameters it reads, leaving a default direction and mode out', () => {
    expect(
      listEntries({
        search: { text: 'a b', mode: 'contains' },
        sort: { field: 'name', direction: 'desc' },
      }),
    ).toEqual([
      ['search', 'a b'],
      ['match', 'contains'],
      ['sort', 'name'],
      ['dir', 'desc'],
    ])
    expect(listEntries({ search: null, sort: { field: 'steps', direction: 'desc' } })).toEqual([
      ['sort', 'steps'],
    ])
    expect(listEntries({ search: { text: 'a', mode: 'prefix' }, sort: null })).toEqual([
      ['search', 'a'],
    ])
  })
})

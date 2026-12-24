import { describe, expect, it } from 'vitest'
import { filterEntries, InvalidFilterError, parseExpand, parseFilterParams } from './filterParams'

function parse(query: string) {
  return parseFilterParams(new URLSearchParams(query))
}

describe('filters in a request', () => {
  it('reads repeated values of one filter and one value of another', () => {
    expect(parse('status=ERROR&status=PENDING&version=v2&name=a%20b')).toEqual({
      status: ['ERROR', 'PENDING'],
      applicationVersion: ['v2'],
      name: ['a b'],
    })
  })

  it('reads nothing when no filter is given', () => {
    expect(parse('range=24h&after=1:x')).toEqual({})
  })

  it('keeps each value once', () => {
    expect(parse('queue=a&queue=b&queue=a')).toEqual({ queue: ['a', 'b'] })
  })

  it.each([
    ['a name that is not a filter in unset', 'unset=created_at'],
    ['a control character', 'name=a%00b'],
    ['a value over 1,024 characters', `user=${'x'.repeat(1_025)}`],
    ['more than 100 values', Array.from({ length: 101 }, (_, i) => `queue=q${i}`).join('&')],
  ])('refuses %s', (_, query) => {
    expect(() => parse(query)).toThrow(InvalidFilterError)
  })

  it('reads the empty string as a value and unset as null', () => {
    expect(parse('user=&user=ann&unset=user&unset=queue')).toEqual({
      user: ['', 'ann', null],
      queue: [null],
    })
  })

  it('round-trips through the entries a client sends', () => {
    const filters = {
      status: ['ERROR'],
      applicationVersion: ['v1', 'v2'],
      user: ['a&b=c', '', null],
      queue: [null],
    }
    const params = new URLSearchParams(filterEntries(filters))
    expect(parse(params.toString())).toEqual(filters)
  })
})

describe('which facet is expanded', () => {
  it('accepts facet names and nothing else', () => {
    expect(parseExpand([])).toEqual([])
    expect(parseExpand(['name', 'user', 'name'])).toEqual(['name', 'user'])
    expect(() => parseExpand(['created_at'])).toThrow(InvalidFilterError)
  })
})

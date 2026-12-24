import { describe, expect, it } from 'vitest'
import { allTime, InvalidRangeError, parseRange, resolveRange } from './range'

const hour = 3_600_000
const now = 1_800_000_000_000

describe('resolving a range', () => {
  it.each([
    ['1h', hour],
    ['24h', 24 * hour],
    ['7d', 7 * 24 * hour],
  ] as const)(
    'last %s ends just after now so a row created this millisecond is inside',
    (preset, span) => {
      expect(resolveRange({ kind: 'preset', preset }, now)).toEqual({
        fromMs: now + 1 - span,
        toMs: now + 1,
      })
    },
  )

  it('keeps a custom range as given', () => {
    expect(resolveRange({ kind: 'custom', fromMs: 1000, toMs: 5000 }, now)).toEqual({
      fromMs: 1000,
      toMs: 5000,
    })
  })

  it('has an all-time marker that is not a bounded range', () => {
    expect('fromMs' in allTime).toBe(false)
  })
})

describe('reading a range from the address', () => {
  it('defaults to the last 24 hours', () => {
    expect(parseRange({})).toEqual({ kind: 'preset', preset: '24h' })
  })

  it.each(['1h', '24h', '7d'])('reads the preset %s', (preset) => {
    expect(parseRange({ range: preset })).toEqual({ kind: 'preset', preset })
  })

  it('reads a custom range from whole milliseconds', () => {
    expect(parseRange({ range: 'custom', from: '1000', to: '5000' })).toEqual({
      kind: 'custom',
      fromMs: 1000,
      toMs: 5000,
    })
  })

  it.each([
    [{ range: 'all' }, /range/],
    [{ range: '30d' }, /range/],
    [{ range: 'custom' }, /from and to/],
    [{ range: 'custom', from: '1000' }, /from and to/],
    [{ range: 'custom', from: 'x', to: '5' }, /whole number/],
    [{ range: 'custom', from: '1.5', to: '5' }, /whole number/],
    [{ range: 'custom', from: '-1', to: '5' }, /whole number/],
    [{ range: 'custom', from: '5000', to: '1000' }, /before/],
    [{ range: 'custom', from: '5', to: '5' }, /before/],
    [{ range: '24h', from: '1' }, /only with a custom range/],
  ])('refuses %j', (input, message) => {
    expect(() => parseRange(input)).toThrow(InvalidRangeError)
    expect(() => parseRange(input)).toThrow(message)
  })
})

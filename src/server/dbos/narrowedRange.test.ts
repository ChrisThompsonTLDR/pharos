import { describe, expect, it } from 'vitest'
import type { ExtentField } from './narrowedRange'
import { narrowedRange } from './narrowedRange'
import type { TimeRange } from './range'

const range = { fromMs: 1_000, toMs: 100_000 }

function lookupAnswering(answers: { lo: string | null; hi: string | null }[]) {
  const asked: unknown[][] = []
  const lookup = async (within: TimeRange, _field: ExtentField, values: readonly string[]) => {
    asked.push([within.fromMs, within.toMs, [...values]])
    return answers.shift()
  }
  return { asked, lookup }
}

describe('the span that holds every row of the indexed filters', () => {
  it('keeps the range when no indexed filter is chosen', async () => {
    const { asked, lookup } = lookupAnswering([])
    expect(await narrowedRange(range, { status: ['ERROR'] }, lookup)).toEqual(range)
    expect(asked).toEqual([])
  })

  it('clamps the range to the first and last row, the upper end exclusive', async () => {
    const { lookup } = lookupAnswering([{ lo: '30000', hi: '40000' }])
    expect(await narrowedRange(range, { name: ['a', 'b'] }, lookup)).toEqual({
      fromMs: 30_000,
      toMs: 40_001,
    })
  })

  it('looks each next field up inside the range narrowed so far', async () => {
    const { asked, lookup } = lookupAnswering([
      { lo: '20000', hi: '90000' },
      { lo: '50000', hi: '95000' },
    ])
    const span = await narrowedRange(range, { name: ['a'], applicationVersion: ['v1'] }, lookup)
    expect(span).toEqual({ fromMs: 50_000, toMs: 90_001 })
    expect(asked[1]).toEqual([20_000, 90_001, ['v1']])
  })

  it('skips a field that includes the unset value and one with no value', async () => {
    const { asked, lookup } = lookupAnswering([])
    expect(await narrowedRange(range, { name: ['a', null], user: [null] }, lookup)).toEqual(range)
    expect(asked).toEqual([])
  })

  it('returns nothing when an indexed value has no row in the range', async () => {
    const { lookup } = lookupAnswering([{ lo: null, hi: null }])
    expect(await narrowedRange(range, { executor: ['gone'] }, lookup)).toBeNull()
  })
})

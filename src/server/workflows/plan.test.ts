import { describe, expect, it } from 'vitest'
import { containsLimitMessage } from '../dbos/listOrder'
import { InvalidRangeError } from '../dbos/range'
import { needsCatalog, noCatalog, planBounds } from './plan'

const hour = 3_600_000
const week = { fromMs: 0, toMs: 7 * 24 * hour }
const search = { text: 'pay', mode: 'contains' } as const
const withTrigram = { ...noCatalog, trigram: true }

describe('the plan of a contains-search, shared by the list, the facets and a bulk action', () => {
  it('reads the index catalog for any search, and not for a request without one', () => {
    expect(needsCatalog({}, search)).toBe(true)
    expect(needsCatalog({}, null)).toBe(false)
  })

  it('refuses a range over an hour without the index, naming the recipe', () => {
    expect(() => planBounds(week, {}, search, noCatalog, 50)).toThrow(
      new InvalidRangeError(containsLimitMessage('no-index')),
    )
  })

  it('refuses a text without a trigram over an hour, index or not', () => {
    expect(() => planBounds(week, {}, { ...search, text: 'a-b' }, withTrigram, 50)).toThrow(
      new InvalidRangeError(containsLimitMessage('no-trigram')),
    )
  })

  it('reads the whole range with no row bound when the index serves the text', () => {
    expect(planBounds(week, {}, search, withTrigram, 50)).toMatchObject({
      window: { range: week, scope: { ...search, trigram: true }, limited: false },
      scan: null,
    })
  })

  it('keeps the row bound of an unindexed filter beside the search', () => {
    const plan = planBounds(week, { executor: ['e1'] }, search, withTrigram, 50)
    expect(plan.applied.bounded).toBe(true)
    expect(plan.scan).toBe(50)
  })

  it('accepts an hour without the index', () => {
    const plan = planBounds({ fromMs: 0, toMs: hour }, {}, search, noCatalog, 50)
    expect(plan.window.scope).toEqual(search)
  })
})

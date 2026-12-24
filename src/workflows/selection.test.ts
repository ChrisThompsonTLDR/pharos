import { describe, expect, it } from 'vitest'
import { filterQueryOf, typedCountLabel, typedCountOf } from './bulkActions'
import {
  emptySelection,
  hasSelection,
  loadedState,
  selectAllMatching,
  selectLoaded,
  toggleId,
} from './selection'

describe('the selection of workflows', () => {
  it('toggles single rows and counts them', () => {
    const one = toggleId(emptySelection, 'a')
    expect(hasSelection(one)).toBe(true)
    expect([...toggleId(one, 'b').ids]).toEqual(['a', 'b'])
    expect(hasSelection(toggleId(one, 'a'))).toBe(false)
  })

  it('selects every loaded row and reports none, some or all of them', () => {
    const loaded = ['a', 'b', 'c']
    expect(loadedState(emptySelection, loaded)).toBe('none')
    expect(loadedState(toggleId(emptySelection, 'a'), loaded)).toBe('some')
    expect(loadedState(selectLoaded(emptySelection, loaded), loaded)).toBe('all')
  })

  it('holds a selection of every matching workflow as a flag, never as ids', () => {
    const all = selectAllMatching()
    expect(all.allMatching).toBe(true)
    expect(all.ids.size).toBe(0)
    expect(hasSelection(all)).toBe(true)
    expect(toggleId(all, 'a').allMatching).toBe(false)
  })
})

describe('the filter description of an all-matching selection', () => {
  it('carries the range, filters and search of the list and nothing that pages or sorts it', () => {
    const query = filterQueryOf(
      { range: '7d', from: undefined, to: undefined },
      { status: ['PENDING', 'ENQUEUED'], queue: [null] },
      { text: 'order', mode: 'contains' },
    )
    const params = new URLSearchParams(query)
    expect(params.get('range')).toBe('7d')
    expect(params.getAll('status')).toEqual(['PENDING', 'ENQUEUED'])
    expect(params.getAll('unset')).toEqual(['queue'])
    expect(params.get('search')).toBe('order')
    expect(params.get('match')).toBe('contains')
    expect(params.has('after')).toBe(false)
    expect(params.has('sort')).toBe(false)
  })
})

describe('the typed count of a destructive bulk action', () => {
  it.each([1, 12, 1_234, 10_000])('is asked for as the plain number %i and accepts it', (count) => {
    expect(typedCountLabel(count)).toBe(`Type ${count} to confirm`)
    expect(typedCountOf(String(count))).toBe(count)
  })

  it('accepts the number with separators or spaces, and nothing else', () => {
    expect(typedCountOf('1,234')).toBe(1_234)
    expect(typedCountOf(' 10 000 ')).toBe(10_000)
    expect(typedCountOf('10,000')).toBe(10_000)
    expect(typedCountOf('1,2,3,4')).toBeNull()
    expect(typedCountOf('1,23')).toBeNull()
    expect(typedCountOf('1.234')).toBeNull()
    expect(typedCountOf('012')).toBeNull()
    expect(typedCountOf('')).toBeNull()
    expect(typedCountOf('ten')).toBeNull()
  })
})

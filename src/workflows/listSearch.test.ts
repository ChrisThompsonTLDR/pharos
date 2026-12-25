import { describe, expect, it } from 'vitest'
import { listParamsOf, readListSearch, setSearch, setSort, uniqueById } from './listSearch'

describe('search and sort in the address', () => {
  it('read the text, the mode, the column and the direction as they are', () => {
    expect(readListSearch({ search: 'pay', match: 'contains', sort: 'name', dir: 'desc' })).toEqual(
      {
        search: 'pay',
        match: 'contains',
        sort: 'name',
        dir: 'desc',
      },
    )
    expect(readListSearch({})).toEqual({})
  })

  it('refuse a number or a boolean the address parser made from text, never rewriting it', () => {
    expect(() => readListSearch({ search: 1.1 })).toThrow(/search must be text.*in quotes/)
    expect(() => readListSearch({ search: 1000 })).toThrow(/search must be text/)
    expect(() => readListSearch({ search: true })).toThrow(/search must be text/)
    expect(() => readListSearch({ search: null })).toThrow(/search must be text/)
    expect(readListSearch({ search: '12345678901234567890' })).toEqual({
      search: '12345678901234567890',
    })
  })

  it.each([
    ['a search that is not text', { search: { a: 1 } }],
    ['a match mode that is not known', { search: 'a', match: 'regex' }],
    ['a sort column that is not known', { sort: 'created' }],
    ['a direction that is not known', { sort: 'name', dir: 'up' }],
    ['a match mode without a search', { match: 'contains' }],
    ['a direction without a sort', { dir: 'asc' }],
  ])('refuse %s', (_, search) => {
    expect(() => readListSearch(search)).toThrow()
  })

  it('turn into the search and sort a read takes', () => {
    expect(listParamsOf({ search: 'pay', sort: 'steps' })).toEqual({
      search: { text: 'pay', mode: 'prefix' },
      sort: { field: 'steps', direction: 'desc' },
    })
    expect(listParamsOf({ match: undefined })).toEqual({ search: null, sort: null })
    expect(listParamsOf({ search: 'a', match: 'contains', sort: 'name', dir: 'desc' })).toEqual({
      search: { text: 'a', mode: 'contains' },
      sort: { field: 'name', direction: 'desc' },
    })
  })
})

describe('changing the search', () => {
  it('sets a prefix search and goes back to the first page', () => {
    expect(setSearch({ range: '7d' }, 'pay', 'prefix', false)).toEqual({
      search: 'pay',
      match: undefined,
      after: undefined,
      through: undefined,
    })
  })

  it('clears the mode with the text', () => {
    expect(setSearch({ search: 'a', match: 'contains' }, '', 'contains', false)).toEqual({
      search: undefined,
      match: undefined,
      after: undefined,
      through: undefined,
    })
  })

  it.each([
    ['the default range', {}],
    ['24 hours', { range: '24h' }],
    ['7 days', { range: '7d' }],
    ['a custom range over an hour', { range: 'custom', from: 0, to: 3_600_001 }],
  ])('sets the range to 1 hour when contains-search is chosen on %s', (_, current) => {
    expect(setSearch(current, 'pay', 'contains', false)).toEqual({
      search: 'pay',
      match: 'contains',
      range: '1h',
      from: undefined,
      to: undefined,
      after: undefined,
      through: undefined,
    })
  })

  it.each([
    ['1 hour', { range: '1h' }],
    ['a custom range of an hour', { range: 'custom', from: 0, to: 3_600_000 }],
  ])('keeps the range when it is already %s', (_, current) => {
    expect(setSearch(current, 'pay', 'contains', false)).toEqual({
      search: 'pay',
      match: 'contains',
      after: undefined,
      through: undefined,
    })
  })

  it.each([
    ['7 days', { range: '7d' }],
    ['the default range', {}],
    ['a custom range over an hour', { range: 'custom', from: 0, to: 3_600_001 }],
  ])('keeps %s when the trigram index serves the text', (_, current) => {
    expect(setSearch(current, 'pay', 'contains', true)).not.toHaveProperty('range')
  })

  it('sets the range to 1 hour when the index exists but the text yields no trigram', () => {
    expect(setSearch({ range: '7d' }, 'ab', 'contains', true)).toMatchObject({ range: '1h' })
  })

  it('leaves the range to the server while it is not known whether the index exists', () => {
    expect(setSearch({ range: '7d' }, 'pay', 'contains', null)).not.toHaveProperty('range')
  })
})

describe('changing the sort', () => {
  it('sets a column with its default direction and goes back to the first page', () => {
    expect(setSort('name', null)).toEqual({
      sort: 'name',
      dir: undefined,
      after: undefined,
      through: undefined,
    })
    expect(setSort('duration', 'asc')).toEqual({
      sort: 'duration',
      dir: 'asc',
      after: undefined,
      through: undefined,
    })
  })

  it('leaves out a direction that is the default', () => {
    expect(setSort('name', 'asc').dir).toBeUndefined()
    expect(setSort('steps', 'desc').dir).toBeUndefined()
  })

  it('clears the column and the direction for newest first', () => {
    expect(setSort(null, 'asc')).toEqual({
      sort: undefined,
      dir: undefined,
      after: undefined,
      through: undefined,
    })
  })
})

describe('rows from several pages of a sorted list', () => {
  it('keep the first appearance of a workflow that moved onto a later page', () => {
    const first = [
      { id: 'a', page: 1 },
      { id: 'b', page: 1 },
    ]
    const second = [
      { id: 'b', page: 2 },
      { id: 'c', page: 2 },
    ]
    expect(uniqueById([...first, ...second])).toEqual([
      { id: 'a', page: 1 },
      { id: 'b', page: 1 },
      { id: 'c', page: 2 },
    ])
  })

  it('leave a list with no repeat as it is', () => {
    expect(uniqueById([{ id: 'a' }, { id: 'b' }])).toEqual([{ id: 'a' }, { id: 'b' }])
    expect(uniqueById([])).toEqual([])
  })
})

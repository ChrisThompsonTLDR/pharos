import { describe, expect, it } from 'vitest'
import {
  clearFilters,
  filtersOf,
  readFilterSearch,
  removeFilterValue,
  setApplication,
  toggleFilterValue,
} from './filterSearch'

describe('filters in the address', () => {
  it('read lists of values, one value, the empty string and null as they are', () => {
    expect(
      readFilterSearch({ status: ['ERROR', 'PENDING'], name: 'checkout', user: ['', null, 'ann'] }),
    ).toEqual({
      status: ['ERROR', 'PENDING'],
      name: ['checkout'],
      user: ['', null, 'ann'],
    })
  })

  it('refuse numbers and booleans the address parser made from text, never rewriting them', () => {
    expect(() => readFilterSearch({ version: 1.1 })).toThrow(/version must be text/)
    expect(() => readFilterSearch({ version: [2] })).toThrow(/version/)
    expect(() => readFilterSearch({ user: true })).toThrow(/user/)
    expect(() => readFilterSearch({ status: null })).not.toThrow()
    expect(readFilterSearch({ version: ['1.10'] })).toEqual({ version: ['1.10'] })
  })

  it('read the application as one value', () => {
    expect(readFilterSearch({ application: 'shop' })).toEqual({ application: 'shop' })
    expect(() => readFilterSearch({ application: ['a', 'b'] })).toThrow()
  })

  it('leave out what is not there and refuse what is not text', () => {
    expect(readFilterSearch({})).toEqual({})
    expect(readFilterSearch({ status: [] })).toEqual({})
    expect(() => readFilterSearch({ status: [{ a: 1 }] })).toThrow(/status/)
    expect(() => readFilterSearch({ queue: true })).toThrow(/queue/)
    expect(() => readFilterSearch({ application: 7 })).toThrow(/application/)
  })

  it('turn into the filters a read takes', () => {
    expect(
      filtersOf({ status: ['ERROR'], version: ['v1'], application: 'shop', user: ['ann'] }),
    ).toEqual({
      status: ['ERROR'],
      applicationVersion: ['v1'],
      application: ['shop'],
      user: ['ann'],
    })
  })
})

describe('changing a filter', () => {
  it('adds a value, keeps the others, and returns to the newest rows', () => {
    const patch = toggleFilterValue({ status: ['ERROR'], after: '1:a' }, 'status', 'PENDING')
    expect(patch).toEqual({ status: ['ERROR', 'PENDING'], after: undefined, through: undefined })
  })

  it('removes a value and drops the whole filter with its last value', () => {
    expect(toggleFilterValue({ status: ['ERROR', 'PENDING'] }, 'status', 'ERROR').status).toEqual([
      'PENDING',
    ])
    expect(toggleFilterValue({ status: ['ERROR'] }, 'status', 'ERROR').status).toBeUndefined()
  })

  it('toggles the empty string and null like any other value', () => {
    expect(toggleFilterValue({ user: ['ann'] }, 'user', '').user).toEqual(['ann', ''])
    expect(toggleFilterValue({ user: ['ann', ''] }, 'user', null).user).toEqual(['ann', '', null])
    expect(toggleFilterValue({ user: [null] }, 'user', null).user).toBeUndefined()
  })

  it('uses the address names, so the application version is "version"', () => {
    expect(toggleFilterValue({}, 'applicationVersion', 'v1')).toMatchObject({ version: ['v1'] })
  })

  it('removes one chip and clears everything', () => {
    expect(removeFilterValue({ queue: ['a', 'b'] }, 'queue', 'a').queue).toEqual(['b'])
    const cleared = clearFilters()
    expect(cleared).toMatchObject({
      status: undefined,
      queue: undefined,
      name: undefined,
      version: undefined,
      executor: undefined,
      user: undefined,
      application: undefined,
      after: undefined,
      through: undefined,
    })
  })

  it('sets and clears the application', () => {
    expect(setApplication('shop')).toMatchObject({ application: 'shop', after: undefined })
    expect(setApplication('').application).toBeUndefined()
  })
})

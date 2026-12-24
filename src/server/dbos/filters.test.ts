import { describe, expect, it } from 'vitest'
import {
  activeFilters,
  boundFilters,
  defaultScanRows,
  filterFields,
  filtersNeedCoverage,
  indexLiftedMessage,
  scanBoundWords,
  scanSinceText,
  unindexedFields,
  unindexedLimitMessage,
  valueLabel,
} from './filters'
import { noIndexCoverage } from './indexRecipes'

describe('which filters are active', () => {
  it('leaves out fields with no values and keeps the order of the fixed list', () => {
    const active = activeFilters({ user: ['u'], status: ['ERROR', 'PENDING'], queue: [] })
    expect(active.map(([field]) => field)).toEqual(['status', 'user'])
    expect(active[0]?.[1]).toEqual(['ERROR', 'PENDING'])
  })

  it('knows the five columns without an index and the two with one', () => {
    expect([...unindexedFields].sort()).toEqual([
      'application',
      'applicationVersion',
      'executor',
      'name',
      'user',
    ])
    expect(filterFields.filter((field) => !unindexedFields.includes(field)).sort()).toEqual([
      'queue',
      'status',
    ])
  })
})

describe('when the index catalog has to be read for a request', () => {
  it('is only when one of the four detectable columns is filtered', () => {
    expect(filtersNeedCoverage({})).toBe(false)
    expect(filtersNeedCoverage({ status: ['ERROR'], queue: ['q'], application: ['a'] })).toBe(false)
    expect(filtersNeedCoverage({ name: [] })).toBe(false)
    for (const field of ['name', 'applicationVersion', 'executor', 'user'] as const) {
      expect(filtersNeedCoverage({ [field]: ['x'] })).toBe(true)
    }
  })
})

describe('the row bound for filters on columns without an index', () => {
  const bound = { workflows: 50_000, since: null }

  it('bounds the scan at the newest 50,000 rows by default, said in words with the time span it covers', () => {
    expect(defaultScanRows).toBe(50_000)
    expect(scanBoundWords(bound)).toBe('newest 50,000 workflows of the range')
    const since = 1_800_000_000_000
    expect(scanBoundWords({ workflows: 50_000, since })).toBe(
      `newest 50,000 workflows of the range (created since ${scanSinceText(since)})`,
    )
    expect(scanBoundWords({ workflows: 5, since: null })).toBe('newest 5 workflows of the range')
    expect(scanBoundWords({ workflows: 1, since: null })).toBe('newest workflow of the range')
    expect(scanBoundWords({ workflows: null, since: null })).toBe('newest workflows of the range')
  })

  it('does not bound a filter on the indexed columns', () => {
    const result = boundFilters({ status: ['ERROR'], queue: ['q'] }, noIndexCoverage)
    expect(result).toEqual({ limitedBy: [], liftedBy: [], bounded: false })
  })

  it('bounds a filter on a column with no index and names it', () => {
    const result = boundFilters({ name: ['checkout'] }, noIndexCoverage)
    expect(result).toEqual({ limitedBy: ['name'], liftedBy: [], bounded: true })
    const several = boundFilters({ executor: ['e'], user: ['u'] }, noIndexCoverage)
    expect(several.limitedBy).toEqual(['executor', 'user'])
    expect(several.bounded).toBe(true)
  })

  it('lifts the bound for a column whose index exists and keeps it for the others', () => {
    const coverage = { ...noIndexCoverage, name: 'full', executor: 'full' } as const
    const result = boundFilters({ name: ['checkout'], user: ['u'] }, coverage)
    expect(result.limitedBy).toEqual(['user'])
    expect(result.liftedBy).toEqual(['name'])
    expect(result.bounded).toBe(true)
  })

  it('does not bound when every filtered column has its index', () => {
    const coverage = { ...noIndexCoverage, name: 'full', executor: 'full' } as const
    const result = boundFilters({ name: ['a'], executor: ['e'] }, coverage)
    expect(result).toEqual({ limitedBy: [], liftedBy: ['name', 'executor'], bounded: false })
  })

  it('keeps the bound for a partial index when the filter includes the unset value', () => {
    const coverage = { ...noIndexCoverage, user: 'set-values' } as const
    expect(boundFilters({ user: ['u'] }, coverage).limitedBy).toEqual([])
    const unset = boundFilters({ user: ['u', null] }, coverage)
    expect(unset.limitedBy).toEqual(['user'])
    expect(unset.bounded).toBe(true)
  })

  it('never lifts the bound for the application column, which has no recipe', () => {
    const coverage = { ...noIndexCoverage, name: 'full' } as const
    expect(boundFilters({ application: ['a'] }, coverage).limitedBy).toEqual(['application'])
  })

  it('says which column it is, the number of workflows and that an index lifts the bound', () => {
    const message = unindexedLimitMessage(['name', 'applicationVersion'], bound)
    expect(message).toContain('workflow name')
    expect(message).toContain('application version')
    expect(message).toContain(`covers only the ${scanBoundWords(bound)}`)
    expect(message).toContain('lifts the bound')
    expect(message).toContain('dbosui_ws_name_created')
    expect(message).toContain('dbosui_ws_version_created')
    expect(message).toContain('docs/index-recipes.md')
  })

  it('does not promise a lift for the application column, which no index can lift', () => {
    expect(unindexedLimitMessage(['application'], bound)).not.toContain('lifts the bound')
    expect(unindexedLimitMessage(['application'], bound)).toContain('can never be lifted')
    const mixed = unindexedLimitMessage(['application', 'name'], bound)
    expect(mixed).toContain('An index on workflow name and the creation time lifts the bound')
    expect(mixed).toContain('The application name bound can never be lifted')
  })

  it('says which columns are not limited because their index exists', () => {
    const message = indexLiftedMessage(['name'], bound)
    expect(message).toContain('workflow name')
    expect(message).toContain(`not limited to the ${scanBoundWords(bound)}`)
    expect(indexLiftedMessage(['name'], null)).toContain('is not limited:')
  })

  it('says the range was read in full, and still names the missing index, when nothing was cut', () => {
    const message = unindexedLimitMessage(['name'], null)
    expect(message).toContain('read in full for this range')
    expect(message).toContain('no database index')
    expect(message).not.toContain('covers only')
    expect(message).toContain('dbosui_ws_name_created')
  })
})

describe('the labels of the empty and the unset value', () => {
  it('tells them apart from each other and from text', () => {
    expect(valueLabel('')).toBe('(none)')
    expect(valueLabel(null)).toBe('(not set)')
    expect(valueLabel('ann')).toBe('ann')
  })

  it('keeps the empty string and null in the active filters', () => {
    expect(activeFilters({ user: ['', null] })).toEqual([['user', ['', null]]])
  })
})

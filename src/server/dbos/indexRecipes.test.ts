import { describe, expect, it } from 'vitest'
import {
  type CatalogIndex,
  detectableFields,
  indexRecipes,
  liftsLimit,
  noIndexCoverage,
  noPrefixCoverage,
  recognizeCatalog,
  recognizeIndexCoverage,
  recognizePrefixCoverage,
  recognizeTrigramIndex,
} from './indexRecipes'

function index(overrides: Partial<CatalogIndex> = {}): CatalogIndex {
  const keys = overrides.key_columns ?? ['name', 'created_at']
  return {
    key_columns: ['name', 'created_at'],
    key_defaults: keys.map(() => true),
    key_prefix: keys.map(() => false),
    key_trigram: keys.map(() => false),
    predicate: null,
    access_method: 'btree',
    valid: true,
    ready: true,
    live: true,
    ...overrides,
  }
}

describe('the list of recognized index definitions', () => {
  it('has one recipe for each of the four columns without a standard index', () => {
    expect(indexRecipes.map((recipe) => recipe.field).sort()).toEqual([
      'applicationVersion',
      'executor',
      'name',
      'user',
    ])
    expect([...detectableFields].sort()).toEqual(indexRecipes.map((recipe) => recipe.field).sort())
  })

  it('names the database column of each recipe', () => {
    expect(Object.fromEntries(indexRecipes.map((recipe) => [recipe.field, recipe.column]))).toEqual(
      {
        name: 'name',
        applicationVersion: 'application_version',
        executor: 'executor_id',
        user: 'authenticated_user',
      },
    )
  })
})

describe('recognizing a (column, creation time) index by its columns', () => {
  it('sees nothing when the table has no matching index', () => {
    expect(recognizeIndexCoverage([])).toEqual(noIndexCoverage)
    expect(recognizeIndexCoverage([index({ key_columns: ['created_at'] })])).toEqual(
      noIndexCoverage,
    )
  })

  it('recognizes each column from its own two-column index, whatever the index is called', () => {
    const coverage = recognizeIndexCoverage([
      index({ key_columns: ['name', 'created_at'] }),
      index({ key_columns: ['executor_id', 'created_at'] }),
      index({ key_columns: ['application_version', 'created_at'] }),
      index({ key_columns: ['authenticated_user', 'created_at'] }),
    ])
    expect(coverage).toEqual({
      name: 'full',
      applicationVersion: 'full',
      executor: 'full',
      user: 'full',
    })
  })

  it('does not take an index with the columns in the other order', () => {
    expect(recognizeIndexCoverage([index({ key_columns: ['created_at', 'name'] })]).name).toBe(
      'none',
    )
  })

  it('does not take an index on the column alone', () => {
    expect(recognizeIndexCoverage([index({ key_columns: ['name'] })]).name).toBe('none')
  })

  it('takes an index that has more key columns after the two', () => {
    const coverage = recognizeIndexCoverage([
      index({ key_columns: ['name', 'created_at', 'workflow_uuid'] }),
    ])
    expect(coverage.name).toBe('full')
  })

  it('does not take an expression index, which has no column at that position', () => {
    expect(recognizeIndexCoverage([index({ key_columns: [null, 'created_at'] })]).name).toBe('none')
    expect(recognizeIndexCoverage([index({ key_columns: ['name', null] })]).name).toBe('none')
  })

  it('does not take an index that is not a btree', () => {
    expect(recognizeIndexCoverage([index({ access_method: 'hash' })]).name).toBe('none')
    expect(recognizeIndexCoverage([index({ access_method: 'gin' })]).name).toBe('none')
  })
})

describe('an index that is present but unusable does not count', () => {
  it.each([
    ['not valid (an interrupted concurrent build)', { valid: false }],
    ['not ready for inserts', { ready: false }],
    ['not live (being dropped)', { live: false }],
  ])('%s', (_label, overrides) => {
    expect(recognizeIndexCoverage([index(overrides)]).name).toBe('none')
  })

  it('still counts a second, usable index on the same columns', () => {
    const coverage = recognizeIndexCoverage([index({ valid: false }), index()])
    expect(coverage.name).toBe('full')
  })
})

describe('an index the planner cannot use for an equality on the column does not count', () => {
  it('does not take a key with a collation other than the column default', () => {
    const coverage = recognizeIndexCoverage([index({ key_defaults: [false, true] })])
    expect(coverage.name).toBe('none')
  })

  it('does not take a key whose operator class cannot serve the filter', () => {
    expect(recognizeIndexCoverage([index({ key_defaults: [true, false] })]).name).toBe('none')
    expect(recognizeIndexCoverage([index({ key_defaults: [false, false] })]).name).toBe('none')
  })

  it('does not take an index whose defaults are unknown', () => {
    expect(recognizeIndexCoverage([index({ key_defaults: [null, null] })]).name).toBe('none')
  })

  it('ignores the collation and class of key columns after the second', () => {
    const coverage = recognizeIndexCoverage([
      index({
        key_columns: ['name', 'created_at', 'workflow_uuid'],
        key_defaults: [true, true, false],
      }),
    ])
    expect(coverage.name).toBe('full')
  })
})

describe('partial indexes', () => {
  it('takes the recipe form (NOT NULL on the same column) as covering values that are set', () => {
    const coverage = recognizeIndexCoverage([
      index({
        key_columns: ['authenticated_user', 'created_at'],
        predicate: '(authenticated_user IS NOT NULL)',
      }),
    ])
    expect(coverage.user).toBe('set-values')
  })

  it('reads the predicate whatever the spacing, quoting and parentheses', () => {
    const coverage = recognizeIndexCoverage([
      index({
        key_columns: ['executor_id', 'created_at'],
        predicate: '( ("executor_id"  IS   NOT NULL) )',
      }),
    ])
    expect(coverage.executor).toBe('set-values')
  })

  it.each([
    ['a predicate on another column', 'application_version', '(name IS NOT NULL)'],
    ['a predicate on a status', 'name', "(status = 'ERROR'::text)"],
    ['an IS NULL predicate', 'name', '(name IS NULL)'],
    ['a compound predicate', 'name', "((name IS NOT NULL) AND (status = 'ERROR'::text))"],
  ])('does not take %s', (_label, column, predicate) => {
    const coverage = recognizeIndexCoverage([
      index({ key_columns: [column, 'created_at'], predicate }),
    ])
    expect(coverage).toEqual(noIndexCoverage)
  })

  it('prefers a full index over a partial one on the same column', () => {
    const coverage = recognizeIndexCoverage([
      index({ key_columns: ['name', 'created_at'], predicate: '(name IS NOT NULL)' }),
      index({ key_columns: ['name', 'created_at'] }),
    ])
    expect(coverage.name).toBe('full')
  })
})

describe('when an index lifts the limit for a filter', () => {
  const coverage = { ...noIndexCoverage, name: 'full', user: 'set-values' } as const

  it('lifts it for every value set when the index is whole', () => {
    expect(liftsLimit(coverage, 'name', ['a', 'b'])).toBe(true)
    expect(liftsLimit(coverage, 'name', [null])).toBe(true)
  })

  it('lifts it for a partial index only when the filter asks for set values', () => {
    expect(liftsLimit(coverage, 'user', ['alice'])).toBe(true)
    expect(liftsLimit(coverage, 'user', ['alice', null])).toBe(false)
    expect(liftsLimit(coverage, 'user', [null])).toBe(false)
  })

  it('does not lift it for a column with no index, or for a column that cannot be detected', () => {
    expect(liftsLimit(coverage, 'executor', ['e'])).toBe(false)
    expect(liftsLimit(coverage, 'application', ['a'])).toBe(false)
    expect(liftsLimit(coverage, 'status', ['ERROR'])).toBe(false)
    expect(liftsLimit(coverage, 'queue', ['q'])).toBe(false)
  })
})

describe('recognizing an index that serves a prefix search', () => {
  const prefixed = (column: string, rest: Partial<CatalogIndex> = {}) =>
    index({ key_columns: [column], key_prefix: [true], ...rest })

  it('sees nothing in a table with only the default indexes', () => {
    expect(recognizePrefixCoverage([])).toEqual(noPrefixCoverage)
    expect(
      recognizePrefixCoverage([
        index({ key_columns: ['workflow_uuid'] }),
        index({ key_columns: ['name', 'created_at'] }),
      ]),
    ).toEqual(noPrefixCoverage)
  })

  it('takes a pattern-ops or C-collation key on the name and on the id, by column', () => {
    expect(recognizePrefixCoverage([prefixed('name')])).toEqual({ name: true, id: false })
    expect(recognizePrefixCoverage([prefixed('workflow_uuid')])).toEqual({
      name: false,
      id: true,
    })
    expect(
      recognizePrefixCoverage([
        index({ key_columns: ['name', 'created_at'], key_prefix: [true, false] }),
        prefixed('workflow_uuid'),
      ]),
    ).toEqual({ name: true, id: true })
  })

  it.each([
    ['not valid', { valid: false }],
    ['not ready', { ready: false }],
    ['not live', { live: false }],
    ['not a btree', { access_method: 'hash' }],
    ['a partial index on a status', { predicate: "(status = 'ERROR'::text)" }],
    ['an expression key', { key_columns: [null] }],
  ])('does not take an index that is %s', (_label, overrides) => {
    expect(recognizePrefixCoverage([prefixed('name', overrides)]).name).toBe(false)
  })

  it('takes the NOT NULL form of a partial index, which a LIKE implies', () => {
    expect(
      recognizePrefixCoverage([prefixed('name', { predicate: '(name IS NOT NULL)' })]).name,
    ).toBe(true)
  })

  it('does not take a prefix-capable key that is not the first key', () => {
    expect(
      recognizePrefixCoverage([
        index({ key_columns: ['created_at', 'name'], key_prefix: [false, true] }),
      ]).name,
    ).toBe(false)
  })

  it('is read with the filter coverage from one catalog list', () => {
    expect(recognizeCatalog([prefixed('name')])).toEqual({
      coverage: noIndexCoverage,
      prefix: { name: true, id: false },
      trigram: false,
    })
  })
})

describe('recognizing the trigram index that serves contains-search', () => {
  const trigram = (rest: Partial<CatalogIndex> = {}) =>
    index({
      key_columns: ['name'],
      key_defaults: [false],
      key_trigram: [true],
      access_method: 'gin',
      ...rest,
    })

  it('sees nothing in a table with only btree indexes', () => {
    expect(recognizeTrigramIndex([])).toBe(false)
    expect(
      recognizeTrigramIndex([
        index({ key_columns: ['name', 'created_at'] }),
        index({ key_columns: ['name'], key_prefix: [true] }),
      ]),
    ).toBe(false)
  })

  it('takes a GIN gin_trgm_ops key on the name, whole or for names that are set', () => {
    expect(recognizeTrigramIndex([trigram()])).toBe(true)
    expect(recognizeTrigramIndex([trigram({ predicate: '(name IS NOT NULL)' })])).toBe(true)
  })

  it.each([
    ['not valid', { valid: false }],
    ['not ready', { ready: false }],
    ['not live', { live: false }],
    ['not a GIN index', { access_method: 'gist' }],
    ['a GIN index with another operator class', { key_trigram: [false] }],
    ['a GIN index with an unreadable operator class', { key_trigram: [null] }],
    ['on another column', { key_columns: ['queue_name'] }],
    ['on an expression', { key_columns: [null] }],
    [
      'on the name only as a later key',
      { key_columns: ['queue_name', 'name'], key_trigram: [true, true] },
    ],
    ['partial on a status', { predicate: "(status = 'ERROR'::text)" }],
    ['partial on another column', { predicate: '(queue_name IS NOT NULL)' }],
    ['partial on names that are not set', { predicate: '(name IS NULL)' }],
  ])('does not take an index that is %s', (_label, overrides) => {
    expect(recognizeTrigramIndex([trigram(overrides)])).toBe(false)
  })

  it('lifts no filter and no prefix search, and is read from the same catalog list', () => {
    expect(recognizeCatalog([trigram()])).toEqual({
      coverage: noIndexCoverage,
      prefix: noPrefixCoverage,
      trigram: true,
    })
  })
})

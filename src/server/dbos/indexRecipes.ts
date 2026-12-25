import type { FilterField, FilterValue } from './filters'

export const detectableFields = ['name', 'applicationVersion', 'executor', 'user'] as const

export type DetectableField = (typeof detectableFields)[number]

export type IndexRecipe = {
  field: DetectableField
  column: string
  acceptedPredicates: readonly ('none' | 'set-values')[]
}

/**
 * The one list of index definitions the app recognizes, by columns and never by name.
 * Each is a btree on workflow_status whose first key column is `column` and whose second is created_at,
 * valid, ready and live (the three pg_index flags: an interrupted CREATE INDEX CONCURRENTLY leaves
 * indisvalid false, indislive is false while an index is being dropped), with the column's own collation
 * on both key columns and the default operator class on created_at, and on the filter column either the
 * default class or a *_pattern_ops class (which still serves equality), so the index can serve
 * `column = ANY(...)`.
 * `set-values` is the recipe form `WHERE column IS NOT NULL`, which serves a filter on
 * values that are set but not on "(not set)".
 */
export const indexRecipes: readonly IndexRecipe[] = [
  { field: 'name', column: 'name', acceptedPredicates: ['none', 'set-values'] },
  {
    field: 'applicationVersion',
    column: 'application_version',
    acceptedPredicates: ['none', 'set-values'],
  },
  { field: 'executor', column: 'executor_id', acceptedPredicates: ['none', 'set-values'] },
  { field: 'user', column: 'authenticated_user', acceptedPredicates: ['none', 'set-values'] },
]

export const timeColumn = 'created_at'
export const indexTable = 'workflow_status'
export const indexAccessMethod = 'btree'

export type CatalogIndex = {
  key_columns: (string | null)[]
  key_defaults: (boolean | null)[]
  key_prefix: (boolean | null)[]
  key_trigram: (boolean | null)[]
  predicate: string | null
  access_method: string
  valid: boolean
  ready: boolean
  live: boolean
}

export type FieldCoverage = 'none' | 'set-values' | 'full'

export type IndexCoverage = Record<DetectableField, FieldCoverage>

export const noIndexCoverage: IndexCoverage = {
  name: 'none',
  applicationVersion: 'none',
  executor: 'none',
  user: 'none',
}

function normalizePredicate(text: string): string {
  let predicate = text.replaceAll('"', '').replace(/\s+/g, ' ').trim().toLowerCase()
  while (predicate.startsWith('(') && predicate.endsWith(')')) {
    predicate = predicate.slice(1, -1).trim()
  }
  return predicate
}

function predicateKind(index: CatalogIndex, column: string): 'none' | 'set-values' | 'other' {
  if (index.predicate === null) {
    return 'none'
  }
  return normalizePredicate(index.predicate) === `${column} is not null` ? 'set-values' : 'other'
}

function covers(index: CatalogIndex, recipe: IndexRecipe): FieldCoverage {
  if (!index.valid || !index.ready || !index.live || index.access_method !== indexAccessMethod) {
    return 'none'
  }
  if (index.key_columns[0] !== recipe.column || index.key_columns[1] !== timeColumn) {
    return 'none'
  }
  if (index.key_defaults[0] !== true || index.key_defaults[1] !== true) {
    return 'none'
  }
  const kind = predicateKind(index, recipe.column)
  if (kind === 'other' || !recipe.acceptedPredicates.includes(kind)) {
    return 'none'
  }
  return kind === 'none' ? 'full' : 'set-values'
}

export function recognizeIndexCoverage(indexes: readonly CatalogIndex[]): IndexCoverage {
  const coverage: IndexCoverage = { ...noIndexCoverage }
  for (const recipe of indexRecipes) {
    for (const index of indexes) {
      const found = covers(index, recipe)
      if (found === 'full' || (found === 'set-values' && coverage[recipe.field] === 'none')) {
        coverage[recipe.field] = found
      }
    }
  }
  return coverage
}

export type PrefixCoverage = { name: boolean; id: boolean }

export const noPrefixCoverage: PrefixCoverage = { name: false, id: false }

export type CatalogCoverage = {
  coverage: IndexCoverage
  prefix: PrefixCoverage
  trigram: boolean
}

export const prefixColumns = { name: 'name', id: 'workflow_uuid' } as const

function servesPrefix(index: CatalogIndex, column: string): boolean {
  if (!index.valid || !index.ready || !index.live || index.access_method !== indexAccessMethod) {
    return false
  }
  if (index.key_columns[0] !== column || index.key_prefix[0] !== true) {
    return false
  }
  const kind = predicateKind(index, column)
  return kind === 'none' || kind === 'set-values'
}

export function recognizePrefixCoverage(indexes: readonly CatalogIndex[]): PrefixCoverage {
  return {
    name: indexes.some((index) => servesPrefix(index, prefixColumns.name)),
    id: indexes.some((index) => servesPrefix(index, prefixColumns.id)),
  }
}

export const trigramAccessMethod = 'gin'
export const trigramColumn = 'name'

export function recognizeTrigramIndex(indexes: readonly CatalogIndex[]): boolean {
  return indexes.some(
    (index) =>
      index.valid &&
      index.ready &&
      index.live &&
      index.access_method === trigramAccessMethod &&
      index.key_columns[0] === trigramColumn &&
      index.key_trigram[0] === true &&
      predicateKind(index, trigramColumn) !== 'other',
  )
}

export function recognizeCatalog(indexes: readonly CatalogIndex[]): CatalogCoverage {
  return {
    coverage: recognizeIndexCoverage(indexes),
    prefix: recognizePrefixCoverage(indexes),
    trigram: recognizeTrigramIndex(indexes),
  }
}

export function isDetectableField(field: FilterField): field is DetectableField {
  return (detectableFields as readonly string[]).includes(field)
}

export function liftsLimit(
  coverage: IndexCoverage,
  field: FilterField,
  values: readonly FilterValue[],
): boolean {
  if (!isDetectableField(field)) {
    return false
  }
  const found = coverage[field]
  if (found === 'full') {
    return true
  }
  return found === 'set-values' && !values.includes(null)
}

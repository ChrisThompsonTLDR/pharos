import {
  type DetectableField,
  type IndexCoverage,
  isDetectableField,
  liftsLimit,
} from './indexRecipes'

export const filterFields = [
  'status',
  'queue',
  'name',
  'applicationVersion',
  'executor',
  'user',
  'application',
] as const

export type FilterField = (typeof filterFields)[number]

export const railFields = filterFields.filter(
  (field): field is Exclude<FilterField, 'application'> => field !== 'application',
)

export type FilterValue = string | null

export type WorkflowFilters = Partial<Record<FilterField, readonly FilterValue[]>>

export const unindexedFields: readonly FilterField[] = [
  'name',
  'applicationVersion',
  'executor',
  'user',
  'application',
]

export const filterLabels: Record<FilterField, string> = {
  status: 'status',
  queue: 'queue',
  name: 'workflow name',
  applicationVersion: 'application version',
  executor: 'executor',
  user: 'user',
  application: 'application',
}

export const facetTopLimit = 20
export const facetExpandedLimit = 500
export const defaultScanRows = 50_000
export const maxScanRows = 1_000_000
export const defaultFacetWorkMemMb = 64
export const minFacetWorkMemMb = 4
export const maxFacetWorkMemMb = 1_024

const textLocale = 'en-US'

export type ScanBound = { workflows: number | null; since: number | null }

export function scanSinceText(sinceMs: number): string {
  return new Date(sinceMs).toLocaleString(textLocale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  })
}

export function scanBoundWords(bound: ScanBound): string {
  const newest =
    bound.workflows === null
      ? 'newest workflows'
      : bound.workflows === 1
        ? 'newest workflow'
        : `newest ${bound.workflows.toLocaleString(textLocale)} workflows`
  const words = `${newest} of the range`
  return bound.since === null ? words : `${words} (created since ${scanSinceText(bound.since)})`
}
export const applicationScanCap = 500_000
export const maxFilterValues = 100
export const maxFilterValueLength = 1_024

export const recipeNames: Record<DetectableField, string> = {
  name: 'pharos_ws_name_created',
  executor: 'pharos_ws_executor_created',
  applicationVersion: 'pharos_ws_version_created',
  user: 'pharos_ws_user_created',
}

export function valueLabel(value: FilterValue): string {
  if (value === null) {
    return '(not set)'
  }
  return value === '' ? '(none)' : value
}

export function activeFilters(filters: WorkflowFilters): [FilterField, readonly FilterValue[]][] {
  const active: [FilterField, readonly FilterValue[]][] = []
  for (const field of filterFields) {
    const values = filters[field]
    if (values !== undefined && values.length > 0) {
      active.push([field, values])
    }
  }
  return active
}

export function filtersNeedCoverage(filters: WorkflowFilters): boolean {
  return activeFilters(filters).some(([field]) => isDetectableField(field))
}

export type Bounded = {
  limitedBy: FilterField[]
  liftedBy: FilterField[]
  bounded: boolean
}

export function boundFilters(filters: WorkflowFilters, coverage: IndexCoverage): Bounded {
  const limitedBy: FilterField[] = []
  const liftedBy: FilterField[] = []
  for (const [field, values] of activeFilters(filters)) {
    if (!unindexedFields.includes(field)) {
      continue
    }
    if (liftsLimit(coverage, field, values)) {
      liftedBy.push(field)
    } else {
      limitedBy.push(field)
    }
  }
  return { limitedBy, liftedBy, bounded: limitedBy.length > 0 }
}

function listed(words: string[]): string {
  if (words.length <= 1) {
    return words.join('')
  }
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`
}

export function unindexedLimitMessage(
  limitedBy: readonly FilterField[],
  bound: ScanBound | null,
): string {
  const columns = listed(limitedBy.map((field) => filterLabels[field]))
  const these = limitedBy.length === 1 ? 'that column has' : 'those columns have'
  const base =
    bound === null
      ? `Filtering by ${columns} was read in full for this range, but ${these} no database index, so a larger range would cover only its newest workflows.`
      : `Filtering by ${columns} covers only the ${scanBoundWords(bound)} because ${these} no database index.`
  const detectable = limitedBy.filter(isDetectableField)
  const never = 'The application name bound can never be lifted: it has no index recipe.'
  if (detectable.length === 0) {
    return `${base} ${never}`
  }
  const recipes = listed(detectable.map((field) => recipeNames[field]))
  const lifted = listed(detectable.map((field) => filterLabels[field]))
  const plural = detectable.length === 1 ? 'recipe' : 'recipes'
  return [
    base,
    `An index on ${lifted} and the creation time lifts the bound for ${detectable.length === 1 ? 'that column' : 'those columns'}.`,
    ...(detectable.length < limitedBy.length ? [never] : []),
    `The matching ${plural} in docs/index-recipes.md: ${recipes}.`,
  ].join(' ')
}

export function indexLiftedMessage(
  liftedBy: readonly FilterField[],
  bound: ScanBound | null,
): string {
  const columns = listed(liftedBy.map((field) => filterLabels[field]))
  const index = liftedBy.length === 1 ? 'a database index on that column' : 'database indexes'
  const limit = bound === null ? 'not limited' : `not limited to the ${scanBoundWords(bound)}`
  return `Filtering by ${columns} is ${limit}: ${index} and the creation time exist.`
}

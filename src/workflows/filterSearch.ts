import {
  type FilterField,
  type FilterValue,
  filterFields,
  maxFilterValues,
  type WorkflowFilters,
} from '../server/dbos/filters'
import { filterParamNames } from '../server/workflows/filterParams'

export type FilterSearch = {
  status?: FilterValue[]
  queue?: FilterValue[]
  name?: FilterValue[]
  version?: FilterValue[]
  executor?: FilterValue[]
  user?: FilterValue[]
  application?: string
}

export class InvalidFilterSearchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidFilterSearchError'
  }
}

type Patch = Record<string, unknown>

const noPosition = { after: undefined, through: undefined }

function textOf(name: string, value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  throw new InvalidFilterSearchError(
    `${name} must be text; write a value that looks like a number or a word such as null in quotes, for example ${name}=["1.10"]`,
  )
}

function filterValueOf(name: string, value: unknown): FilterValue {
  return value === null ? null : textOf(name, value)
}

export function readFilterSearch(search: Record<string, unknown>): FilterSearch {
  const found: Record<string, FilterValue[] | string> = {}
  for (const field of filterFields) {
    const name = filterParamNames[field]
    const raw = search[name]
    if (raw === undefined) {
      continue
    }
    if (field === 'application') {
      found[name] = textOf(name, raw)
      continue
    }
    const values = (Array.isArray(raw) ? raw : [raw]).map((value) => filterValueOf(name, value))
    if (values.length > maxFilterValues) {
      throw new InvalidFilterSearchError(`${name} takes at most ${maxFilterValues} values`)
    }
    if (values.length > 0) {
      found[name] = values
    }
  }
  return found as FilterSearch
}

export function filtersOf(search: FilterSearch): WorkflowFilters {
  const filters: Partial<Record<FilterField, FilterValue[]>> = {}
  for (const field of filterFields) {
    const value = (search as Record<string, FilterValue[] | string | undefined>)[
      filterParamNames[field]
    ]
    if (value !== undefined && value !== '') {
      filters[field] = typeof value === 'string' ? [value] : value
    }
  }
  return filters
}

function valuesOf(search: Record<string, unknown>, field: FilterField): FilterValue[] {
  const value = search[filterParamNames[field]]
  if (value === undefined) {
    return []
  }
  return (Array.isArray(value) ? value : [value]) as FilterValue[]
}

function withValues(field: FilterField, values: FilterValue[]): Patch {
  return {
    [filterParamNames[field]]: values.length === 0 ? undefined : values,
    ...noPosition,
  }
}

export function toggleFilterValue(
  search: Record<string, unknown>,
  field: FilterField,
  value: FilterValue,
): Patch {
  const current = valuesOf(search, field)
  return withValues(
    field,
    current.includes(value) ? current.filter((v) => v !== value) : [...current, value],
  )
}

export function removeFilterValue(
  search: Record<string, unknown>,
  field: FilterField,
  value: FilterValue,
): Patch {
  if (field === 'application') {
    return setApplication('')
  }
  return withValues(
    field,
    valuesOf(search, field).filter((v) => v !== value),
  )
}

export function setApplication(name: string): Patch {
  return { application: name === '' ? undefined : name, ...noPosition }
}

export function clearFilters(): Patch {
  return {
    ...Object.fromEntries(filterFields.map((field) => [filterParamNames[field], undefined])),
    ...noPosition,
  }
}

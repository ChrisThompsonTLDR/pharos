import { hasControlCharacter } from '../controlCharacters'
import {
  activeFilters,
  type FilterField,
  type FilterValue,
  filterFields,
  maxFilterValueLength,
  maxFilterValues,
  type WorkflowFilters,
} from '../dbos/filters'

export class InvalidFilterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidFilterError'
  }
}

export const filterParamNames: Record<FilterField, string> = {
  status: 'status',
  queue: 'queue',
  name: 'name',
  applicationVersion: 'version',
  executor: 'executor',
  user: 'user',
  application: 'application',
}

export const nullParam = 'unset'

export function parseFilterParams(params: URLSearchParams): WorkflowFilters {
  const unsetNames = new Set(params.getAll(nullParam))
  const known = new Set(Object.values(filterParamNames))
  for (const name of unsetNames) {
    if (!known.has(name)) {
      throw new InvalidFilterError(`${nullParam} must name a filter: ${[...known].join(', ')}`)
    }
  }
  const filters: Partial<Record<FilterField, FilterValue[]>> = {}
  for (const field of filterFields) {
    const name = filterParamNames[field]
    const values: FilterValue[] = [...new Set(params.getAll(name))]
    if (unsetNames.has(name)) {
      values.push(null)
    }
    if (values.length === 0) {
      continue
    }
    if (values.length > maxFilterValues) {
      throw new InvalidFilterError(`${name} takes at most ${maxFilterValues} values`)
    }
    for (const value of values) {
      if (value === null) {
        continue
      }
      if (value.length > maxFilterValueLength) {
        throw new InvalidFilterError(
          `each ${name} value must be at most ${maxFilterValueLength} characters`,
        )
      }
      if (hasControlCharacter(value)) {
        throw new InvalidFilterError(`${name} must not contain control characters`)
      }
    }
    filters[field] = values
  }
  return filters
}

export function filterEntries(filters: WorkflowFilters): [string, string][] {
  return activeFilters(filters).flatMap(([field, values]) =>
    values.map((value): [string, string] =>
      value === null ? [nullParam, filterParamNames[field]] : [filterParamNames[field], value],
    ),
  )
}

export function parseExpand(values: string[]): FilterField[] {
  return [...new Set(values)].map((value) => {
    const field = filterFields.find((candidate) => candidate === value)
    if (field === undefined) {
      throw new InvalidFilterError(`expand must be one of ${filterFields.join(', ')}`)
    }
    return field
  })
}

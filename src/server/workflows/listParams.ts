import { hasControlCharacter } from '../controlCharacters'
import {
  defaultDirection,
  maxSearchLength,
  type SearchMode,
  type SortDirection,
  type SortField,
  searchModes,
  sortDirections,
  sortFields,
  type WorkflowSearch,
  type WorkflowSort,
} from '../dbos/listOrder'
import { InvalidFilterError } from './filterParams'

export type ListParams = { search: WorkflowSearch | null; sort: WorkflowSort | null }

function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name)
  if (values.length > 1) {
    throw new InvalidFilterError(`${name} takes one value`)
  }
  return values[0] ?? null
}

function oneOf<T extends string>(name: string, value: string, allowed: readonly T[]): T {
  const found = allowed.find((candidate) => candidate === value)
  if (found === undefined) {
    throw new InvalidFilterError(`${name} must be one of ${allowed.join(', ')}`)
  }
  return found
}

function searchOf(params: URLSearchParams): WorkflowSearch | null {
  const text = single(params, 'search')
  const mode = single(params, 'match')
  if (text === null) {
    if (mode !== null) {
      throw new InvalidFilterError('match needs a search')
    }
    return null
  }
  if (text === '') {
    throw new InvalidFilterError('search must not be empty')
  }
  if (text.length > maxSearchLength) {
    throw new InvalidFilterError(`search must be at most ${maxSearchLength} characters`)
  }
  if (hasControlCharacter(text)) {
    throw new InvalidFilterError('search must not contain control characters')
  }
  return { text, mode: mode === null ? 'prefix' : oneOf<SearchMode>('match', mode, searchModes) }
}

function sortOf(params: URLSearchParams): WorkflowSort | null {
  const field = single(params, 'sort')
  const direction = single(params, 'dir')
  if (field === null) {
    if (direction !== null) {
      throw new InvalidFilterError('dir needs a sort')
    }
    return null
  }
  const chosen = oneOf<SortField>('sort', field, sortFields)
  return {
    field: chosen,
    direction:
      direction === null
        ? defaultDirection(chosen)
        : oneOf<SortDirection>('dir', direction, sortDirections),
  }
}

export function parseListParams(params: URLSearchParams): ListParams {
  return { search: searchOf(params), sort: sortOf(params) }
}

export function listEntries({ search, sort }: ListParams): [string, string][] {
  const entries: [string, string][] = []
  if (search !== null) {
    entries.push(['search', search.text])
    if (search.mode !== 'prefix') {
      entries.push(['match', search.mode])
    }
  }
  if (sort !== null) {
    entries.push(['sort', sort.field])
    if (sort.direction !== defaultDirection(sort.field)) {
      entries.push(['dir', sort.direction])
    }
  }
  return entries
}

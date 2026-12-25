import {
  containsLimit,
  containsLimitMs,
  defaultDirection,
  type SearchMode,
  type SortDirection,
  type SortField,
  searchModes,
  sortDirections,
  sortFields,
} from '../server/dbos/listOrder'
import type { ListParams } from '../server/workflows/listParams'

export type ListSearch = {
  search?: string
  match?: 'contains'
  sort?: SortField
  dir?: SortDirection
}

export class InvalidListSearchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidListSearchError'
  }
}

type Patch = Record<string, unknown>

const noPosition = { after: undefined, through: undefined }

function textOf(name: string, value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  throw new InvalidListSearchError(
    `${name} must be text; write a value that looks like a number or a word such as true or null in quotes, for example ${name}="1.10"`,
  )
}

function oneOf<T extends string>(name: string, value: unknown, allowed: readonly T[]): T {
  const found = allowed.find((candidate) => candidate === value)
  if (found === undefined) {
    throw new InvalidListSearchError(`${name} must be one of ${allowed.join(', ')}`)
  }
  return found
}

export function readListSearch(search: Record<string, unknown>): ListSearch {
  const found: ListSearch = {}
  if (search.search !== undefined) {
    found.search = textOf('search', search.search)
  }
  if (search.match !== undefined) {
    if (found.search === undefined) {
      throw new InvalidListSearchError('match needs a search')
    }
    if (oneOf<SearchMode>('match', search.match, searchModes) === 'contains') {
      found.match = 'contains'
    }
  }
  if (search.sort !== undefined) {
    found.sort = oneOf<SortField>('sort', search.sort, sortFields)
  }
  if (search.dir !== undefined) {
    if (found.sort === undefined) {
      throw new InvalidListSearchError('dir needs a sort')
    }
    found.dir = oneOf<SortDirection>('dir', search.dir, sortDirections)
  }
  return found
}

export function listParamsOf(search: ListSearch): ListParams {
  return {
    search:
      search.search === undefined || search.search === ''
        ? null
        : { text: search.search, mode: search.match ?? 'prefix' },
    sort:
      search.sort === undefined
        ? null
        : { field: search.sort, direction: search.dir ?? defaultDirection(search.sort) },
  }
}

export function uniqueById<T extends { id: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>()
  return rows.filter((row) => {
    if (seen.has(row.id)) {
      return false
    }
    seen.add(row.id)
    return true
  })
}

function spanMs(current: Record<string, unknown>): number {
  if (current.range === undefined || current.range === '24h') {
    return 86_400_000
  }
  if (current.range === '1h') {
    return containsLimitMs
  }
  if (current.range === 'custom') {
    return Number(current.to) - Number(current.from)
  }
  return 604_800_000
}

export function setSearch(
  current: Record<string, unknown>,
  text: string,
  mode: SearchMode,
  trigramIndex: boolean | null,
): Patch {
  if (text === '') {
    return { search: undefined, match: undefined, ...noPosition }
  }
  const patch: Patch = {
    search: text,
    match: mode === 'contains' ? 'contains' : undefined,
    ...noPosition,
  }
  if (
    trigramIndex !== null &&
    containsLimit({ text, mode }, trigramIndex) !== null &&
    spanMs(current) > containsLimitMs
  ) {
    return { ...patch, range: '1h', from: undefined, to: undefined }
  }
  return patch
}

export function setSort(field: SortField | null, direction: SortDirection | null): Patch {
  if (field === null) {
    return { sort: undefined, dir: undefined, ...noPosition }
  }
  return {
    sort: field,
    dir: direction === null || direction === defaultDirection(field) ? undefined : direction,
    ...noPosition,
  }
}

import {
  type Bounded,
  boundFilters,
  type FilterField,
  filtersNeedCoverage,
  type WorkflowFilters,
} from '../dbos/filters'
import { type CatalogCoverage, noIndexCoverage, noPrefixCoverage } from '../dbos/indexRecipes'
import {
  containsRefusal,
  type SearchWindow,
  searchWindow,
  sortCapFor,
  type WorkflowSearch,
  type WorkflowSort,
} from '../dbos/listOrder'
import {
  InvalidRangeError,
  parseRange,
  type RangeRequest,
  resolveRange,
  type TimeRange,
} from '../dbos/range'
import { type Cursor, parseCursor } from './cursor'
import { parseExpand, parseFilterParams } from './filterParams'
import { parseListParams } from './listParams'

const asOfFutureMs = 60_000
const asOfPastMs = 3_600_000

export const noCatalog: CatalogCoverage = { coverage: noIndexCoverage, prefix: noPrefixCoverage }

function pinnedAsOf(value: string, now: number): number {
  const asOf = Number(value)
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(asOf)) {
    throw new InvalidRangeError('asOf must be a whole number of milliseconds since 1970')
  }
  if (asOf > now + asOfFutureMs || asOf < now - asOfPastMs) {
    throw new InvalidRangeError('asOf must be within the last hour and not in the future')
  }
  return asOf
}

function parseOffset(value: string, cap: number): number {
  const offset = Number(value)
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(offset) || offset >= cap) {
    throw new InvalidRangeError(
      `after must be a whole number of rows below the sort cap of ${cap} when the list is sorted`,
    )
  }
  return offset
}

export type ListRequest = {
  asOfMs: number
  range: TimeRange
  after: Cursor | null
  offset: number
  filters: WorkflowFilters
  search: WorkflowSearch | null
  sort: WorkflowSort | null
  wantsTotal: boolean
}

export function parseListRequest(
  params: URLSearchParams,
  nowMs: number,
  sortCap: number,
): ListRequest {
  let asOfMs = nowMs
  const pinned = params.get('asOf')
  if (pinned !== null) {
    asOfMs = pinnedAsOf(pinned, nowMs)
  }
  const range = resolveRange(
    parseRange({
      range: params.get('range') ?? undefined,
      from: params.get('from') ?? undefined,
      to: params.get('to') ?? undefined,
    }),
    asOfMs,
  )
  const { search, sort } = parseListParams(params)
  const refusal = containsRefusal(range, search)
  if (refusal !== null) {
    throw new InvalidRangeError(refusal)
  }
  let after: Cursor | null = null
  let offset = 0
  const cursor = params.get('after')
  if (cursor !== null) {
    if (sort === null) {
      after = parseCursor(cursor)
    } else {
      offset = parseOffset(cursor, sortCapFor(sort.field, sortCap))
    }
  }
  const filters = parseFilterParams(params)
  return {
    asOfMs,
    range,
    after,
    offset,
    filters,
    search,
    sort,
    wantsTotal: params.get('total') === '1',
  }
}

export function needsCatalog(filters: WorkflowFilters, search: WorkflowSearch | null): boolean {
  return filtersNeedCoverage(filters) || search?.mode === 'prefix'
}

export type ListPlan = { applied: Bounded; window: SearchWindow; scan: number | null }

export function planBounds(
  range: TimeRange,
  filters: WorkflowFilters,
  search: WorkflowSearch | null,
  catalog: CatalogCoverage,
  scanRows: number,
): ListPlan {
  const applied = boundFilters(filters, catalog.coverage)
  const window = searchWindow(range, search, catalog.prefix)
  return { applied, window, scan: applied.bounded || window.limited ? scanRows : null }
}

export type FacetsRequest = {
  requested: RangeRequest
  filters: WorkflowFilters
  expand: FilterField[]
  search: WorkflowSearch | null
}

export function parseFacetsRequest(params: URLSearchParams, nowMs: number): FacetsRequest {
  const requested = parseRange({
    range: params.get('range') ?? undefined,
    from: params.get('from') ?? undefined,
    to: params.get('to') ?? undefined,
  })
  const filters = parseFilterParams(params)
  const expand = parseExpand(params.getAll('expand'))
  const { search } = parseListParams(params)
  const refusal = containsRefusal(resolveRange(requested, nowMs), search)
  if (refusal !== null) {
    throw new InvalidRangeError(refusal)
  }
  return { requested, filters, expand, search }
}

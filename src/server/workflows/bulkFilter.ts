import type { ConnectionDeps } from '../connections/endpoints'
import type { WorkflowFilters } from '../dbos/filters'
import { InvalidRangeError, parseRange, type RangeRequest, resolveRange } from '../dbos/range'
import { type BulkMatches, readBulkMatches } from '../dbos/read'
import { indexCoverage } from '../indexes/coverage'
import { InvalidFilterError, parseFilterParams } from './filterParams'
import { parseListParams } from './listParams'
import { type ListPlan, needsCatalog, noCatalog, planBounds } from './plan'
import { cachedScanProbe } from './scanProbe'

export class BulkFilterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BulkFilterError'
  }
}

export type FilterWindow = {
  fromMs: number
  toMs: number
  bounded: boolean
  limitedBy: string[]
  searchBounded: boolean
  scanRows: number
  scanCut: boolean
  scanSince: number | null
}

export type FilterResolution = Omit<BulkMatches, 'overCap'> &
  ({ overCap: true; window: null } | { overCap: false; window: FilterWindow })

export type FilterResolver = (
  deps: ConnectionDeps,
  readUrl: string,
  query: string,
  asOfMs: number,
) => Promise<FilterResolution>

export const resolveFilterSelection: FilterResolver = async (deps, readUrl, query, asOfMs) => {
  const params = new URLSearchParams(query)
  let range: ReturnType<typeof resolveRange>
  let requested: RangeRequest
  let filters: WorkflowFilters
  let search: ReturnType<typeof parseListParams>['search']
  try {
    requested = parseRange({
      range: params.get('range') ?? undefined,
      from: params.get('from') ?? undefined,
      to: params.get('to') ?? undefined,
    })
    range = resolveRange(requested, asOfMs)
    search = parseListParams(params).search
    filters = parseFilterParams(params)
  } catch (error) {
    if (error instanceof InvalidRangeError || error instanceof InvalidFilterError) {
      throw new BulkFilterError(error.message)
    }
    throw error
  }
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  const catalog = needsCatalog(filters, search)
    ? await indexCoverage.get(readUrl, settings, deps.indexRecheckSeconds * 1000)
    : noCatalog
  let plan: ListPlan
  try {
    plan = planBounds(range, filters, search, catalog, deps.scanRows)
  } catch (error) {
    if (error instanceof InvalidRangeError) {
      throw new BulkFilterError(error.message)
    }
    throw error
  }
  const { applied, window, scan } = plan
  const matches = await readBulkMatches(
    readUrl,
    { range: window.range, filters, search: window.scope, cap: deps.bulkCap, scan },
    settings,
  )
  if (matches.overCap) {
    return { ...matches, overCap: true, window: null }
  }
  const probe =
    scan === null
      ? { cut: false, since: null }
      : await cachedScanProbe({ readUrl, requested, range: window.range, scan, settings })
  return {
    ...matches,
    overCap: false,
    window: {
      fromMs: range.fromMs,
      toMs: range.toMs,
      bounded: applied.bounded,
      limitedBy: applied.limitedBy,
      searchBounded: window.limited,
      scanRows: deps.scanRows,
      scanCut: probe.cut,
      scanSince: probe.since,
    },
  }
}

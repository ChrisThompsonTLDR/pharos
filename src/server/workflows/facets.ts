import { createHash } from 'node:crypto'
import { activeReadTarget, type ConnectionDeps } from '../connections/endpoints'
import {
  ColumnPermissionError,
  describeFailure,
  isPermissionDenied,
  PoolBusyError,
  QueryTimeoutError,
  UnsupportedSchemaVersionError,
} from '../dbos/errors'
import {
  activeFilters,
  type FilterField,
  filterLabels,
  railFields,
  type WorkflowFilters,
} from '../dbos/filters'
import { containsRefusal, type SearchWindow, type WorkflowSearch } from '../dbos/listOrder'
import {
  InvalidRangeError,
  parseRange,
  type RangeRequest,
  resolveRange,
  type TimeRange,
} from '../dbos/range'
import {
  type FacetRead,
  type ReadSettings,
  readApplications,
  readFacets,
  readUnreadableFields,
} from '../dbos/read'
import { indexCoverage } from '../indexes/coverage'
import { overviewCache } from '../overview/cache'
import { overviewConcurrency, overviewLimiter } from '../overview/limiter'
import { InvalidFilterError, parseExpand, parseFilterParams } from './filterParams'
import { parseListParams } from './listParams'
import { needsCatalog, noCatalog, planBounds } from './plan'
import { rangeKey } from './scanProbe'

export type FacetFailure = {
  error:
    | 'query_timeout'
    | 'pool_busy'
    | 'unsupported_schema_version'
    | 'permission_denied'
    | 'database_unreachable'
  message: string
}

export type FacetOutcome = ({ state: 'ok' } & FacetRead) | ({ state: 'failed' } & FacetFailure)

export type RailField = (typeof railFields)[number]

export type WorkflowFacetsResponse = {
  asOfMs: number
  refreshSeconds: number
  applied: {
    fromMs: number
    toMs: number
    limitedBy: FilterField[]
    liftedBy: FilterField[]
    bounded: boolean
    searchBounded: boolean
    scanRows: number
  }
  facets: Record<RailField, FacetOutcome>
  applications: FacetOutcome
}

export type FacetsFailure = {
  error: 'bad_request' | 'no_active_connection' | 'connection_unusable'
  message: string
}

function refuse(status: number, error: FacetsFailure['error'], message: string): Response {
  const body: FacetsFailure = { error, message }
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function failureOf(what: string, error: unknown): FacetFailure {
  if (error instanceof QueryTimeoutError) {
    return { error: 'query_timeout', message: error.message }
  }
  if (error instanceof PoolBusyError) {
    return { error: 'pool_busy', message: error.message }
  }
  if (error instanceof UnsupportedSchemaVersionError) {
    return { error: 'unsupported_schema_version', message: error.message }
  }
  if (error instanceof ColumnPermissionError) {
    return { error: 'permission_denied', message: error.message }
  }
  console.error(`the ${what} facet could not be read`, error)
  return { error: 'database_unreachable', message: describeFailure(error) }
}

export function facetFailureStatus(failure: FacetFailure): number {
  switch (failure.error) {
    case 'query_timeout':
      return 504
    case 'pool_busy':
      return 503
    case 'unsupported_schema_version':
      return 409
    case 'permission_denied':
    case 'database_unreachable':
      return 502
  }
}

export type FacetsDeps = ConnectionDeps

export async function facetsEndpoint(deps: FacetsDeps, request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams
  let requested: RangeRequest
  let filters: WorkflowFilters
  let expand: FilterField[]
  let search: WorkflowSearch | null
  try {
    requested = parseRange({
      range: params.get('range') ?? undefined,
      from: params.get('from') ?? undefined,
      to: params.get('to') ?? undefined,
    })
    filters = parseFilterParams(params)
    expand = parseExpand(params.getAll('expand'))
    search = parseListParams(params).search
    const refusal = containsRefusal(resolveRange(requested, Date.now()), search)
    if (refusal !== null) {
      throw new InvalidRangeError(refusal)
    }
  } catch (error) {
    if (error instanceof InvalidRangeError || error instanceof InvalidFilterError) {
      return refuse(400, 'bad_request', error.message)
    }
    throw error
  }
  const target = await activeReadTarget(deps, request)
  if (target.state === 'none') {
    return refuse(409, 'no_active_connection', 'no DBOS connection is active')
  }
  if (target.state === 'unusable') {
    return refuse(409, 'connection_unusable', target.message)
  }
  const settings: ReadSettings = {
    statementTimeoutMs: deps.statementTimeoutMs,
    poolSize: deps.poolSize,
  }
  const asOfMs = Date.now()
  const fullRange: TimeRange = resolveRange(requested, asOfMs)
  let applied: ReturnType<typeof planBounds>['applied']
  let window: SearchWindow
  try {
    const catalog = needsCatalog(filters, search)
      ? await indexCoverage.get(target.readUrl, settings, deps.indexRecheckSeconds * 1000)
      : noCatalog
    ;({ applied, window } = planBounds(fullRange, filters, search, catalog, deps.scanRows))
  } catch (error) {
    const failure = failureOf('index', error)
    return Response.json(failure, {
      status: facetFailureStatus(failure),
      headers: { 'cache-control': 'no-store' },
    })
  }
  const readUrl = target.readUrl
  const digest = createHash('sha256').update(readUrl).digest('hex')
  const limit = overviewConcurrency(deps.poolSize)

  async function cachedRead<T>(key: string, work: () => Promise<T>): Promise<T> {
    const { value } = await overviewCache.get(key, () => overviewLimiter.run(digest, limit, work))
    return value
  }

  async function railOf(fields: readonly RailField[]): Promise<Record<RailField, FacetOutcome>> {
    const facets = await readFacets(
      readUrl,
      {
        fields,
        range: window.range,
        filters,
        expanded,
        search: window.scope,
        scanCap: deps.scanRows,
        workMemMb: deps.facetWorkMemMb,
      },
      settings,
    )
    return Object.fromEntries(
      fields.map((field) => [field, { state: 'ok', ...facets[field] }]),
    ) as Record<RailField, FacetOutcome>
  }

  async function attributed(error: unknown): Promise<Record<RailField, FacetOutcome>> {
    const unreadable = await readUnreadableFields(readUrl, railFields, settings)
    if (unreadable.length === 0 || unreadable.length === railFields.length) {
      throw error
    }
    console.error(`the ${unreadable.join(', ')} facets could not be read`, error)
    const filtered = activeFilters(filters)
      .map(([field]) => field)
      .filter((field): field is RailField => unreadable.includes(field as RailField))
    if (filtered.length > 0) {
      const labels = filtered.map((field) => filterLabels[field])
      throw new ColumnPermissionError(
        `${describeFailure(error)}: the filter on the ${labels.join(', ')} column cannot be applied because the connection cannot read it`,
        labels,
      )
    }
    const denied = (field: RailField): FacetOutcome => ({
      state: 'failed',
      error: 'permission_denied',
      message: `${describeFailure(error)}: it cannot read the ${filterLabels[field]} column`,
    })
    const answered = await railOf(railFields.filter((field) => !unreadable.includes(field)))
    return { ...answered, ...Object.fromEntries(unreadable.map((field) => [field, denied(field)])) }
  }

  async function rail(): Promise<Record<RailField, FacetOutcome>> {
    try {
      return await railOf(railFields)
    } catch (error) {
      if (!isPermissionDenied(error)) {
        throw error
      }
      return attributed(error)
    }
  }

  async function outcome<T>(
    what: string,
    work: () => Promise<T>,
  ): Promise<{ state: 'ok'; value: T } | ({ state: 'failed' } & FacetFailure)> {
    try {
      return { state: 'ok', value: await work() }
    } catch (error) {
      return { state: 'failed', ...failureOf(what, error) }
    }
  }

  const expanded = [...expand].sort()
  const spanKey = `${rangeKey(requested)}|${applied.bounded ? 'bounded' : 'full'}`
  const railKey = `${digest}|facets|${spanKey}|${JSON.stringify(filters)}|${JSON.stringify(expanded)}|${JSON.stringify(window.scope)}|${window.limited}|${deps.scanRows}|${deps.facetWorkMemMb}`
  const [railed, applications] = await Promise.all([
    outcome('rail', () => cachedRead(railKey, rail)),
    outcome('application', () =>
      cachedRead(`${digest}|applications|${rangeKey(requested)}`, () =>
        readApplications(readUrl, { range: fullRange }, settings),
      ),
    ),
  ])
  const facets =
    railed.state === 'ok'
      ? railed.value
      : (Object.fromEntries(railFields.map((field) => [field, railed])) as Record<
          RailField,
          FacetOutcome
        >)
  const body: WorkflowFacetsResponse = {
    asOfMs,
    refreshSeconds: deps.pollOverviewSeconds,
    applied: {
      fromMs: fullRange.fromMs,
      toMs: fullRange.toMs,
      limitedBy: applied.limitedBy,
      liftedBy: applied.liftedBy,
      bounded: applied.bounded,
      searchBounded: window.limited,
      scanRows: deps.scanRows,
    },
    facets,
    applications:
      applications.state === 'ok' ? { state: 'ok', ...applications.value } : applications,
  }
  return Response.json(body, { headers: { 'cache-control': 'no-store' } })
}

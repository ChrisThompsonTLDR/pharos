import { activeReadTarget, type ConnectionDeps } from '../connections/endpoints'
import { hasControlCharacter } from '../controlCharacters'
import {
  describeFailure,
  InvalidStoredDataError,
  PoolBusyError,
  QueryTimeoutError,
  UnsupportedSchemaVersionError,
} from '../dbos/errors'
import type { FilterField, WorkflowFilters } from '../dbos/filters'
import { maxLoadedPayloadBytes } from '../dbos/limits'
import {
  containsRefusal,
  sortCapFor,
  type WorkflowSearch,
  type WorkflowSort,
} from '../dbos/listOrder'
import { InvalidRangeError, parseRange, type RangeRequest, resolveRange } from '../dbos/range'
import {
  inlinePayloadLimitBytes,
  type PayloadBody,
  type PayloadSide,
  type RelatedPage,
  readPayloadBody,
  readRelatedWorkflows,
  readWorkflowDetail,
  readWorkflowLineage,
  readWorkflowList,
  readWorkflowPayloads,
  readWorkflowSteps,
  type ScanProbe,
  type Total,
  type WorkflowDetail,
  type WorkflowLineage,
  type WorkflowPayloads,
  type WorkflowStepsPage,
  type WorkflowSummary,
} from '../dbos/read'
import { indexCoverage } from '../indexes/coverage'
import { type Cursor, InvalidCursorError, parseCursor } from './cursor'
import { InvalidFilterError, parseFilterParams } from './filterParams'
import { parseListParams } from './listParams'
import { needsCatalog, noCatalog, planBounds } from './plan'
import { cachedScanProbe } from './scanProbe'

export const pageSize = 50
const maxIdLength = 1_024
const asOfFutureMs = 60_000
const asOfPastMs = 3_600_000

export type WorkflowListResponse = {
  asOfMs: number
  pollSeconds: number
  workflows: WorkflowSummary[]
  next: Cursor | null
  nextOffset: number | null
  scanSince?: number | null
  total: Total | null
  applied: {
    fromMs: number
    toMs: number
    limitedBy: FilterField[]
    liftedBy: FilterField[]
    bounded: boolean
    sort: (WorkflowSort & { cap: number }) | null
    search: WorkflowSearch | null
    searchBounded: boolean
    scanRows: number
    scanCut: boolean | null
    scanSince: number | null
  }
}

export type WorkflowListFailure = {
  error:
    | 'bad_request'
    | 'not_found'
    | 'no_active_connection'
    | 'connection_unusable'
    | 'unsupported_schema_version'
    | 'query_timeout'
    | 'pool_busy'
    | 'database_unreachable'
    | 'invalid_stored_data'
  message: string
}

export type WorkflowDetailResponse = {
  asOfMs: number
  pollSeconds: number
  workflow: WorkflowDetail
}

export type WorkflowDetailFailure = {
  error: WorkflowListFailure['error'] | 'not_found'
  message: string
}

function json(
  status: number,
  body: WorkflowListResponse | WorkflowDetailResponse | WorkflowDetailFailure,
): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

export function refuse(
  status: number,
  error: WorkflowDetailFailure['error'],
  message: string,
): Response {
  return json(status, { error, message })
}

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

function parseScanSince(value: string): number | null {
  if (value === 'none') {
    return null
  }
  const since = Number(value)
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(since)) {
    throw new InvalidRangeError(
      'scanSince must be none or a whole number of milliseconds since 1970',
    )
  }
  return since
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

export async function listEndpoint(deps: ConnectionDeps, request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams
  const target = await activeReadTarget(deps, request)
  if (target.state === 'none') {
    return refuse(409, 'no_active_connection', 'no DBOS connection is active')
  }
  if (target.state === 'unusable') {
    return refuse(409, 'connection_unusable', target.message)
  }
  const now = Date.now()
  let asOfMs = now
  let range: ReturnType<typeof resolveRange>
  let requested: RangeRequest
  let after: Cursor | null = null
  let offset = 0
  let carriedSince: number | null | undefined
  let filters: WorkflowFilters
  let search: WorkflowSearch | null
  let sort: WorkflowSort | null
  try {
    const pinned = params.get('asOf')
    if (pinned !== null) {
      asOfMs = pinnedAsOf(pinned, now)
    }
    requested = parseRange({
      range: params.get('range') ?? undefined,
      from: params.get('from') ?? undefined,
      to: params.get('to') ?? undefined,
    })
    range = resolveRange(requested, asOfMs)
    const lists = parseListParams(params)
    search = lists.search
    sort = lists.sort
    const refusal = containsRefusal(range, search)
    if (refusal !== null) {
      throw new InvalidRangeError(refusal)
    }
    const cursor = params.get('after')
    if (cursor !== null) {
      if (sort === null) {
        after = parseCursor(cursor)
      } else {
        offset = parseOffset(cursor, sortCapFor(sort.field, deps.sortCap))
      }
    }
    const carried = params.get('scanSince')
    if (carried !== null) {
      carriedSince = parseScanSince(carried)
    }
    filters = parseFilterParams(params)
  } catch (error) {
    if (
      error instanceof InvalidRangeError ||
      error instanceof InvalidCursorError ||
      error instanceof InvalidFilterError
    ) {
      return refuse(400, 'bad_request', error.message)
    }
    throw error
  }
  const wantsTotal = params.get('total') === '1'
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  try {
    const catalog = needsCatalog(filters, search)
      ? await indexCoverage.get(target.readUrl, settings, deps.indexRecheckSeconds * 1000)
      : noCatalog
    const { applied, window, scan } = planBounds(range, filters, search, catalog, deps.scanRows)
    let since = carriedSince
    let probe: ScanProbe | null = null
    if (scan !== null && since === undefined) {
      probe = await cachedScanProbe({
        readUrl: target.readUrl,
        requested,
        range: window.range,
        scan,
        settings,
      })
      since = probe.cut ? probe.since : null
    }
    const page = await readWorkflowList(
      target.readUrl,
      {
        range: window.range,
        after,
        limit: pageSize,
        totalRange: wantsTotal ? window.range : null,
        scan,
        since,
        filters,
        search: window.scope,
        order: sort === null ? null : { sort, cap: sortCapFor(sort.field, deps.sortCap), offset },
      },
      settings,
    )
    const shownProbe = after === null && offset === 0 ? probe : null
    return json(200, {
      asOfMs,
      pollSeconds: deps.pollListSeconds,
      workflows: page.workflows,
      next: page.next,
      nextOffset: page.nextOffset,
      ...(scan === null || since === undefined ? {} : { scanSince: since }),
      total: page.total,
      applied: {
        fromMs: range.fromMs,
        toMs: range.toMs,
        limitedBy: applied.limitedBy,
        liftedBy: applied.liftedBy,
        bounded: applied.bounded,
        sort: sort === null ? null : { ...sort, cap: sortCapFor(sort.field, deps.sortCap) },
        search,
        searchBounded: window.limited,
        scanRows: deps.scanRows,
        scanCut: shownProbe === null ? null : shownProbe.cut,
        scanSince: shownProbe === null ? null : shownProbe.since,
      },
    })
  } catch (error) {
    return readFailure('the workflow list', error)
  }
}

export function readFailure(what: string, error: unknown): Response {
  if (error instanceof QueryTimeoutError) {
    return refuse(504, 'query_timeout', error.message)
  }
  if (error instanceof PoolBusyError) {
    return refuse(503, 'pool_busy', error.message)
  }
  if (error instanceof UnsupportedSchemaVersionError) {
    return refuse(409, 'unsupported_schema_version', error.message)
  }
  if (error instanceof InvalidStoredDataError) {
    return refuse(502, 'invalid_stored_data', error.message)
  }
  console.error(`${what} could not be read`, error)
  return refuse(502, 'database_unreachable', describeFailure(error))
}

export type DetailDeps = ConnectionDeps & { pollDetailSeconds: number }

export async function detailEndpoint(deps: DetailDeps, request: Request): Promise<Response> {
  const workflowId = workflowIdOf(new URL(request.url).searchParams)
  if (workflowId instanceof Response) {
    return workflowId
  }
  const target = await activeReadTarget(deps, request)
  if (target.state === 'none') {
    return refuse(409, 'no_active_connection', 'no DBOS connection is active')
  }
  if (target.state === 'unusable') {
    return refuse(409, 'connection_unusable', target.message)
  }
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  try {
    const workflow = await readWorkflowDetail(target.readUrl, workflowId, settings)
    if (workflow === null) {
      return refuse(404, 'not_found', 'This workflow no longer exists in the DBOS database.')
    }
    return json(200, { asOfMs: Date.now(), pollSeconds: deps.pollDetailSeconds, workflow })
  } catch (error) {
    return readFailure('the workflow', error)
  }
}

export type WorkflowStepsResponse = WorkflowStepsPage & { asOfMs: number; pollSeconds: number }

const maxStepNumber = 2_147_483_647

function parseAfterStep(value: string | null): number | null {
  if (value === null) {
    return null
  }
  const step = Number(value)
  if (!/^(0|[1-9][0-9]*)$/.test(value) || step > maxStepNumber) {
    throw new InvalidRangeError(`after must be a step number from 0 to ${maxStepNumber}`)
  }
  return step
}

export async function stepsEndpoint(deps: DetailDeps, request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams
  const workflowId = params.get('id')
  if (workflowId === null || workflowId === '' || workflowId.length > maxIdLength) {
    return refuse(400, 'bad_request', `id must be 1 to ${maxIdLength} characters`)
  }
  if (hasControlCharacter(workflowId)) {
    return refuse(400, 'bad_request', 'id must not contain control characters')
  }
  let after: number | null
  try {
    after = parseAfterStep(params.get('after'))
  } catch (error) {
    if (error instanceof InvalidRangeError) {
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
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  try {
    const page = await readWorkflowSteps(
      target.readUrl,
      { workflowId, after, withTotals: after === null || params.get('total') === '1' },
      settings,
    )
    return Response.json(
      { ...page, asOfMs: Date.now(), pollSeconds: deps.pollDetailSeconds },
      { headers: { 'cache-control': 'no-store' } },
    )
  } catch (error) {
    return readFailure('the workflow steps', error)
  }
}

export function workflowIdOf(params: URLSearchParams): string | Response {
  const workflowId = params.get('id')
  if (workflowId === null || workflowId === '' || workflowId.length > maxIdLength) {
    return refuse(400, 'bad_request', `id must be 1 to ${maxIdLength} characters`)
  }
  if (hasControlCharacter(workflowId)) {
    return refuse(400, 'bad_request', 'id must not contain control characters')
  }
  return workflowId
}

function isPayloadSide(value: string | null): value is PayloadSide {
  return value === 'input' || value === 'output'
}

export type WorkflowPayloadsResponse = {
  asOfMs: number
  inlineLimitBytes: number
  loadLimitBytes: number
  payloads: WorkflowPayloads
}

export type PayloadBodyResponse = {
  asOfMs: number
  loadLimitBytes: number
  body: PayloadBody
}

function payloadReply(status: number, body: WorkflowPayloadsResponse | PayloadBodyResponse) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

export async function payloadsEndpoint(deps: DetailDeps, request: Request): Promise<Response> {
  const workflowId = workflowIdOf(new URL(request.url).searchParams)
  if (workflowId instanceof Response) {
    return workflowId
  }
  const target = await activeReadTarget(deps, request)
  if (target.state === 'none') {
    return refuse(409, 'no_active_connection', 'no DBOS connection is active')
  }
  if (target.state === 'unusable') {
    return refuse(409, 'connection_unusable', target.message)
  }
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  try {
    const payloads = await readWorkflowPayloads(target.readUrl, workflowId, settings)
    if (payloads === null) {
      return refuse(404, 'not_found', 'This workflow no longer exists in the DBOS database.')
    }
    return payloadReply(200, {
      asOfMs: Date.now(),
      inlineLimitBytes: inlinePayloadLimitBytes,
      loadLimitBytes: maxLoadedPayloadBytes,
      payloads,
    })
  } catch (error) {
    return readFailure('the workflow payloads', error)
  }
}

export async function payloadLoadEndpoint(deps: DetailDeps, request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams
  const workflowId = workflowIdOf(params)
  if (workflowId instanceof Response) {
    return workflowId
  }
  const side = params.get('part')
  if (!isPayloadSide(side)) {
    return refuse(400, 'bad_request', 'part must be input or output')
  }
  const target = await activeReadTarget(deps, request)
  if (target.state === 'none') {
    return refuse(409, 'no_active_connection', 'no DBOS connection is active')
  }
  if (target.state === 'unusable') {
    return refuse(409, 'connection_unusable', target.message)
  }
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  try {
    const body = await readPayloadBody(target.readUrl, workflowId, side, settings)
    if (body === null) {
      return refuse(404, 'not_found', 'This workflow no longer exists in the DBOS database.')
    }
    return payloadReply(200, {
      asOfMs: Date.now(),
      loadLimitBytes: maxLoadedPayloadBytes,
      body,
    })
  } catch (error) {
    return readFailure('the workflow payload', error)
  }
}

export type WorkflowLineageResponse = WorkflowLineage & { asOfMs: number; pollSeconds: number }

export type WorkflowRelatedPageResponse = RelatedPage & { asOfMs: number; pollSeconds: number }

const relatedSections = ['lineage', 'children', 'forks'] as const

type RelatedSection = (typeof relatedSections)[number]

function isRelatedSection(value: string | null): value is RelatedSection {
  return relatedSections.some((section) => section === value)
}

export async function relatedEndpoint(deps: DetailDeps, request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams
  const workflowId = workflowIdOf(params)
  if (workflowId instanceof Response) {
    return workflowId
  }
  const section = params.get('section')
  if (!isRelatedSection(section)) {
    return refuse(400, 'bad_request', `section must be one of ${relatedSections.join(', ')}`)
  }
  let after: Cursor | null = null
  try {
    const cursor = params.get('after')
    after = cursor === null ? null : parseCursor(cursor)
  } catch (error) {
    if (error instanceof InvalidCursorError) {
      return refuse(400, 'bad_request', error.message)
    }
    throw error
  }
  if (section === 'lineage' && after !== null) {
    return refuse(400, 'bad_request', 'the lineage section has no pages')
  }
  const target = await activeReadTarget(deps, request)
  if (target.state === 'none') {
    return refuse(409, 'no_active_connection', 'no DBOS connection is active')
  }
  if (target.state === 'unusable') {
    return refuse(409, 'connection_unusable', target.message)
  }
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  try {
    const body =
      section === 'lineage'
        ? await readWorkflowLineage(target.readUrl, workflowId, settings)
        : await readRelatedWorkflows(
            target.readUrl,
            {
              kind: section,
              workflowId,
              after,
              withTotal: after === null || params.get('total') === '1',
            },
            settings,
          )
    return Response.json(
      { ...body, asOfMs: Date.now(), pollSeconds: deps.pollDetailSeconds },
      { headers: { 'cache-control': 'no-store' } },
    )
  } catch (error) {
    return readFailure(`the workflow ${section}`, error)
  }
}

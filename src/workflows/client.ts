import type { FilterField, WorkflowFilters } from '../server/dbos/filters'
import type { WorkflowSearch } from '../server/dbos/listOrder'
import type {
  PayloadBodyResponse,
  WorkflowDetailFailure,
  WorkflowDetailResponse,
  WorkflowLineageResponse,
  WorkflowListResponse,
  WorkflowPayloadsResponse,
  WorkflowRelatedPageResponse,
  WorkflowStepsResponse,
} from '../server/workflows/endpoints'
import type { WorkflowFacetsResponse } from '../server/workflows/facets'
import { filterEntries } from '../server/workflows/filterParams'
import { type ListParams, listEntries } from '../server/workflows/listParams'

export type {
  PayloadBodyResponse,
  WorkflowDetailResponse,
  WorkflowFacetsResponse,
  WorkflowLineageResponse,
  WorkflowListResponse,
  WorkflowPayloadsResponse,
  WorkflowRelatedPageResponse,
  WorkflowStepsResponse,
}

export type RangeSearch = { range: string; from: number | undefined; to: number | undefined }

export class WorkflowListError extends Error {
  readonly kind: WorkflowDetailFailure['error'] | 'network' | 'unexpected'

  constructor(kind: WorkflowListError['kind'], message: string) {
    super(message)
    this.name = 'WorkflowListError'
    this.kind = kind
  }
}

export const backgroundPollHeader = 'x-background-poll'

export type ListRequest = {
  range: RangeSearch
  after: string | null
  asOf: number | null
  scanSince?: number | null
  total: boolean
  filters: WorkflowFilters
  list: ListParams
  background: boolean
  signal: AbortSignal
}

export function rangeParams(range: RangeSearch): URLSearchParams {
  const params = new URLSearchParams({ range: range.range })
  if (range.from !== undefined) {
    params.set('from', String(range.from))
  }
  if (range.to !== undefined) {
    params.set('to', String(range.to))
  }
  return params
}

function addressOf(request: ListRequest): string {
  const params = rangeParams(request.range)
  if (request.after !== null) {
    params.set('after', request.after)
  }
  if (request.asOf !== null) {
    params.set('asOf', String(request.asOf))
  }
  if (request.scanSince !== undefined) {
    params.set('scanSince', request.scanSince === null ? 'none' : String(request.scanSince))
  }
  if (request.total) {
    params.set('total', '1')
  }
  for (const [name, value] of filterEntries(request.filters)) {
    params.append(name, value)
  }
  for (const [name, value] of listEntries(request.list)) {
    params.append(name, value)
  }
  return `/api/workflows?${params}`
}

export async function getJson<T>(
  address: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<T> {
  let response: Response
  try {
    response = await fetch(address, { headers, signal })
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    throw new WorkflowListError('network', 'The server could not be reached.')
  }
  if (response.ok) {
    return (await response.json()) as T
  }
  const body: unknown = await response.json().catch(() => null)
  if (
    typeof body === 'object' &&
    body !== null &&
    'error' in body &&
    'message' in body &&
    typeof body.message === 'string'
  ) {
    throw new WorkflowListError(body.error as WorkflowDetailFailure['error'], body.message)
  }
  throw new WorkflowListError('unexpected', `The server answered HTTP ${response.status}.`)
}

export function fetchWorkflowList(request: ListRequest): Promise<WorkflowListResponse> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (request.background) {
    headers[backgroundPollHeader] = '1'
  }
  return getJson(addressOf(request), headers, request.signal)
}

export type FacetsRequest = {
  range: RangeSearch
  filters: WorkflowFilters
  search: WorkflowSearch | null
  expand: readonly FilterField[]
  background: boolean
  signal: AbortSignal
}

export function fetchWorkflowFacets(request: FacetsRequest): Promise<WorkflowFacetsResponse> {
  const params = rangeParams(request.range)
  for (const [name, value] of listEntries({ search: request.search, sort: null })) {
    params.append(name, value)
  }
  for (const field of request.expand) {
    params.append('expand', field)
  }
  for (const [name, value] of filterEntries(request.filters)) {
    params.append(name, value)
  }
  const headers: Record<string, string> = { accept: 'application/json' }
  if (request.background) {
    headers[backgroundPollHeader] = '1'
  }
  return getJson(`/api/workflow-facets?${params}`, headers, request.signal)
}

export function fetchWorkflowDetail(
  workflowId: string,
  background: boolean,
  signal: AbortSignal,
): Promise<WorkflowDetailResponse> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (background) {
    headers[backgroundPollHeader] = '1'
  }
  return getJson(`/api/workflow-detail?${new URLSearchParams({ id: workflowId })}`, headers, signal)
}

export function fetchWorkflowSteps(
  workflowId: string,
  after: number | null,
  background: boolean,
  signal: AbortSignal,
  withTotals: boolean,
): Promise<WorkflowStepsResponse> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (background) {
    headers[backgroundPollHeader] = '1'
  }
  const params = new URLSearchParams({ id: workflowId })
  if (after !== null) {
    params.set('after', String(after))
  }
  if (withTotals) {
    params.set('total', '1')
  }
  return getJson(`/api/workflow-steps?${params}`, headers, signal)
}

export function fetchWorkflowLineage(
  workflowId: string,
  background: boolean,
  signal: AbortSignal,
): Promise<WorkflowLineageResponse> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (background) {
    headers[backgroundPollHeader] = '1'
  }
  const params = new URLSearchParams({ id: workflowId, section: 'lineage' })
  return getJson(`/api/workflow-related?${params}`, headers, signal)
}

export function fetchRelatedWorkflows(
  workflowId: string,
  section: 'children' | 'forks',
  after: string | null,
  background: boolean,
  signal: AbortSignal,
  withTotal: boolean,
): Promise<WorkflowRelatedPageResponse> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (background) {
    headers[backgroundPollHeader] = '1'
  }
  const params = new URLSearchParams({ id: workflowId, section })
  if (after !== null) {
    params.set('after', after)
  }
  if (withTotal) {
    params.set('total', '1')
  }
  return getJson(`/api/workflow-related?${params}`, headers, signal)
}

export function fetchWorkflowPayloads(
  workflowId: string,
  background: boolean,
  signal: AbortSignal,
): Promise<WorkflowPayloadsResponse> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (background) {
    headers[backgroundPollHeader] = '1'
  }
  return getJson(
    `/api/workflow-payloads?${new URLSearchParams({ id: workflowId })}`,
    headers,
    signal,
  )
}

export function fetchPayloadBody(
  workflowId: string,
  part: 'input' | 'output',
  signal: AbortSignal,
): Promise<PayloadBodyResponse> {
  return getJson(
    `/api/workflow-payload-load?${new URLSearchParams({ id: workflowId, part })}`,
    { accept: 'application/json' },
    signal,
  )
}

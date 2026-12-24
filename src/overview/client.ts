import type { OverviewFailure, Panel, PanelResponse } from '../server/overview/endpoints'
import { backgroundPollHeader, WorkflowListError } from '../workflows/client'

export type { OverviewFailure, Panel, PanelResponse }

export type OverviewRange = {
  range: string | undefined
  from: number | undefined
  to: number | undefined
}

export type PanelRequest = {
  panel: Panel
  range: OverviewRange
  background: boolean
  signal: AbortSignal
}

function addressOf({ panel, range }: PanelRequest): string {
  const params = new URLSearchParams()
  if (range.range !== undefined) {
    params.set('range', range.range)
  }
  if (range.from !== undefined) {
    params.set('from', String(range.from))
  }
  if (range.to !== undefined) {
    params.set('to', String(range.to))
  }
  const query = params.toString()
  return `/api/overview/${panel}${query === '' ? '' : `?${query}`}`
}

export async function fetchPanel<P extends Panel>(request: PanelRequest & { panel: P }) {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (request.background) {
    headers[backgroundPollHeader] = '1'
  }
  let response: Response
  try {
    response = await fetch(addressOf(request), { headers, signal: request.signal })
  } catch (error) {
    if (request.signal.aborted) {
      throw error
    }
    throw new WorkflowListError('network', 'The server could not be reached.')
  }
  if (response.ok) {
    return (await response.json()) as PanelResponse<P>
  }
  const body: unknown = await response.json().catch(() => null)
  if (
    typeof body === 'object' &&
    body !== null &&
    'error' in body &&
    'message' in body &&
    typeof body.message === 'string'
  ) {
    throw new WorkflowListError((body as OverviewFailure).error, body.message)
  }
  throw new WorkflowListError('unexpected', `The server answered HTTP ${response.status}.`)
}

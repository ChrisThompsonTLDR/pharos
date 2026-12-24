import type { ScheduleListFailure, ScheduleListResponse } from '../server/schedules/endpoints'
import { backgroundPollHeader } from '../workflows/client'

export type { ScheduleListResponse }

export class ScheduleListError extends Error {
  readonly kind: ScheduleListFailure['error'] | 'network' | 'unexpected'

  constructor(kind: ScheduleListError['kind'], message: string) {
    super(message)
    this.name = 'ScheduleListError'
    this.kind = kind
  }
}

export async function fetchSchedules(request: {
  background: boolean
  signal: AbortSignal
}): Promise<ScheduleListResponse> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (request.background) {
    headers[backgroundPollHeader] = '1'
  }
  let response: Response
  try {
    response = await fetch('/api/schedules', { headers, signal: request.signal })
  } catch (error) {
    if (request.signal.aborted) {
      throw error
    }
    throw new ScheduleListError('network', 'The server could not be reached.')
  }
  if (response.ok) {
    return response.json()
  }
  const body: unknown = await response.json().catch(() => null)
  if (
    typeof body === 'object' &&
    body !== null &&
    'error' in body &&
    'message' in body &&
    typeof body.message === 'string'
  ) {
    throw new ScheduleListError(body.error as ScheduleListFailure['error'], body.message)
  }
  throw new ScheduleListError('unexpected', `The server answered HTTP ${response.status}.`)
}

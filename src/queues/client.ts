import type { QueueListFailure, QueueListResponse } from '../server/queues/endpoints'
import { backgroundPollHeader } from '../workflows/client'

export type { QueueListResponse }

export class QueueListError extends Error {
  readonly kind: QueueListFailure['error'] | 'network' | 'unexpected'

  constructor(kind: QueueListError['kind'], message: string) {
    super(message)
    this.name = 'QueueListError'
    this.kind = kind
  }
}

export async function fetchQueues(request: {
  background: boolean
  signal: AbortSignal
}): Promise<QueueListResponse> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (request.background) {
    headers[backgroundPollHeader] = '1'
  }
  let response: Response
  try {
    response = await fetch('/api/queues', { headers, signal: request.signal })
  } catch (error) {
    if (request.signal.aborted) {
      throw error
    }
    throw new QueueListError('network', 'The server could not be reached.')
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
    throw new QueueListError(body.error as QueueListFailure['error'], body.message)
  }
  throw new QueueListError('unexpected', `The server answered HTTP ${response.status}.`)
}

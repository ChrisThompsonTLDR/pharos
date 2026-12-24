import type { CancelOutcome, CancelScopeView } from '../server/actions/cancel'
import type { DeleteOutcome, DeleteScopeView } from '../server/actions/delete'
import type { EnqueueContextView, EnqueueOutcome } from '../server/actions/enqueue'
import type { ForkOutcome, ForkScopeView } from '../server/actions/fork'
import type { QueueParameters } from '../server/actions/queueParameters'
import type {
  DeleteQueueOutcome,
  DeleteQueueScopeView,
  RegisterQueueOutcome,
} from '../server/actions/queues'
import type { RestartAction, RestartOutcome, RestartScopeView } from '../server/actions/restart'
import type { SendOutcome } from '../server/actions/send'

export type {
  CancelOutcome,
  CancelScopeView,
  DeleteOutcome,
  DeleteQueueOutcome,
  DeleteQueueScopeView,
  DeleteScopeView,
  EnqueueContextView,
  EnqueueOutcome,
  ForkOutcome,
  ForkScopeView,
  RegisterQueueOutcome,
  RestartAction,
  RestartOutcome,
  RestartScopeView,
  SendOutcome,
}

export class ActionError extends Error {
  readonly kind: string
  readonly affected: number | null
  readonly outcome: string | null
  readonly runId: string | null

  constructor(
    kind: string,
    message: string,
    affected: number | null = null,
    outcome: string | null = null,
    runId: string | null = null,
  ) {
    super(message)
    this.runId = runId
    this.name = 'ActionError'
    this.kind = kind
    this.affected = affected
    this.outcome = outcome
  }
}

async function failureOf(response: Response): Promise<ActionError> {
  const body: unknown = await response.json().catch(() => null)
  if (
    typeof body === 'object' &&
    body !== null &&
    'error' in body &&
    'message' in body &&
    typeof body.error === 'string' &&
    typeof body.message === 'string'
  ) {
    const affected = 'affected' in body && typeof body.affected === 'number' ? body.affected : null
    const outcome = 'outcome' in body && typeof body.outcome === 'string' ? body.outcome : null
    const runId = 'runId' in body && typeof body.runId === 'string' ? body.runId : null
    return new ActionError(body.error, body.message, affected, outcome, runId)
  }
  if (response.status === 403) {
    return new ActionError('forbidden', 'The server refused this action for your role.')
  }
  return new ActionError('unexpected', `The server answered HTTP ${response.status}.`)
}

export async function send(request: () => Promise<Response>): Promise<Response> {
  let response: Response
  try {
    response = await request()
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error
    }
    throw new ActionError('network', 'The server could not be reached.')
  }
  if (!response.ok) {
    throw await failureOf(response)
  }
  return response
}

export async function fetchCancelScope(
  workflowId: string,
  includeChildren: boolean,
  signal: AbortSignal,
): Promise<CancelScopeView> {
  const params = new URLSearchParams({ id: workflowId })
  if (includeChildren) {
    params.set('children', '1')
  }
  const response = await send(() =>
    fetch(`/api/workflow-actions/cancel-scope?${params}`, {
      headers: { accept: 'application/json' },
      signal,
    }),
  )
  return (await response.json()) as CancelScopeView
}

export async function postCancel(
  csrfToken: string | null,
  request: { id: string; cancelChildren: boolean; expectedCount: number; scope: string },
): Promise<CancelOutcome> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  }
  if (csrfToken !== null) {
    headers['x-csrf-token'] = csrfToken
  }
  const response = await send(() =>
    fetch('/api/workflow-actions/cancel', {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
    }),
  )
  return (await response.json()) as CancelOutcome
}

export async function fetchRestartScope(
  action: RestartAction,
  workflowId: string,
  signal: AbortSignal,
): Promise<RestartScopeView> {
  const params = new URLSearchParams({ id: workflowId })
  const response = await send(() =>
    fetch(`/api/workflow-actions/${action}?${params}`, {
      headers: { accept: 'application/json' },
      signal,
    }),
  )
  return (await response.json()) as RestartScopeView
}

export async function postRestart(
  action: RestartAction,
  csrfToken: string | null,
  request: { id: string; expectedCount: number; scope: string; startStep?: number },
): Promise<RestartOutcome> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  }
  if (csrfToken !== null) {
    headers['x-csrf-token'] = csrfToken
  }
  const response = await send(() =>
    fetch(`/api/workflow-actions/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
    }),
  )
  return (await response.json()) as RestartOutcome
}

export async function fetchForkScope(
  workflowId: string,
  signal: AbortSignal,
): Promise<ForkScopeView> {
  const params = new URLSearchParams({ id: workflowId })
  const response = await send(() =>
    fetch(`/api/workflow-actions/fork?${params}`, {
      headers: { accept: 'application/json' },
      signal,
    }),
  )
  return (await response.json()) as ForkScopeView
}

export async function postFork(
  csrfToken: string | null,
  request: {
    id: string
    expectedCount: number
    scope: string
    startStep: number
    applicationVersion?: string
    queueName?: string
  },
): Promise<ForkOutcome> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  }
  if (csrfToken !== null) {
    headers['x-csrf-token'] = csrfToken
  }
  const response = await send(() =>
    fetch('/api/workflow-actions/fork', {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
    }),
  )
  return (await response.json()) as ForkOutcome
}

export async function fetchDeleteScope(
  workflowId: string,
  includeChildren: boolean,
  signal: AbortSignal,
): Promise<DeleteScopeView> {
  const params = new URLSearchParams({ id: workflowId })
  if (includeChildren) {
    params.set('children', '1')
  }
  const response = await send(() =>
    fetch(`/api/workflow-actions/delete-scope?${params}`, {
      headers: { accept: 'application/json' },
      signal,
    }),
  )
  return (await response.json()) as DeleteScopeView
}

export async function postDelete(
  csrfToken: string | null,
  request: { id: string; deleteChildren: boolean; expectedCount: number; scope: string },
): Promise<DeleteOutcome> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  }
  if (csrfToken !== null) {
    headers['x-csrf-token'] = csrfToken
  }
  const response = await send(() =>
    fetch('/api/workflow-actions/delete', {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
    }),
  )
  return (await response.json()) as DeleteOutcome
}

export async function fetchEnqueueContext(signal: AbortSignal): Promise<EnqueueContextView> {
  const response = await send(() =>
    fetch('/api/workflow-actions/enqueue', {
      headers: { accept: 'application/json' },
      signal,
    }),
  )
  return (await response.json()) as EnqueueContextView
}

export function postHeaders(csrfToken: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  }
  if (csrfToken !== null) {
    headers['x-csrf-token'] = csrfToken
  }
  return headers
}

export async function postEnqueue(
  csrfToken: string | null,
  request: {
    connectionId: string
    workflowName: string
    queueName: string
    arguments: string
    applicationVersion?: string
    requestId: string
    expectedCount: number
  },
): Promise<EnqueueOutcome> {
  const response = await send(() =>
    fetch('/api/workflow-actions/enqueue', {
      method: 'POST',
      headers: postHeaders(csrfToken),
      body: JSON.stringify(request),
    }),
  )
  return (await response.json()) as EnqueueOutcome
}

export async function postSend(
  csrfToken: string | null,
  request: {
    connectionId: string
    destinationId: string
    topic?: string
    message: string
    requestId: string
    expectedCount: number
  },
): Promise<SendOutcome> {
  const response = await send(() =>
    fetch('/api/workflow-actions/send', {
      method: 'POST',
      headers: postHeaders(csrfToken),
      body: JSON.stringify(request),
    }),
  )
  return (await response.json()) as SendOutcome
}

export async function postRegisterQueue(
  csrfToken: string | null,
  request: { name: string; expectedCount: number } & QueueParameters,
): Promise<RegisterQueueOutcome> {
  const response = await send(() =>
    fetch('/api/queue-actions/register', {
      method: 'POST',
      headers: postHeaders(csrfToken),
      body: JSON.stringify(request),
    }),
  )
  return (await response.json()) as RegisterQueueOutcome
}

export async function fetchDeleteQueueScope(
  name: string,
  signal: AbortSignal,
): Promise<DeleteQueueScopeView> {
  const response = await send(() =>
    fetch(`/api/queue-actions/delete-scope?${new URLSearchParams({ name })}`, {
      headers: { accept: 'application/json' },
      signal,
    }),
  )
  return (await response.json()) as DeleteQueueScopeView
}

export async function postDeleteQueue(
  csrfToken: string | null,
  request: { connectionId: string; name: string; expectedCount: number },
): Promise<DeleteQueueOutcome> {
  const response = await send(() =>
    fetch('/api/queue-actions/delete', {
      method: 'POST',
      headers: postHeaders(csrfToken),
      body: JSON.stringify(request),
    }),
  )
  return (await response.json()) as DeleteQueueOutcome
}

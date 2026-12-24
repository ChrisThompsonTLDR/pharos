import { useQuery } from '@tanstack/react-query'
import { useRef } from 'react'
import type { ExecutorsFailure, ExecutorsResponse } from '../server/executors/endpoints'
import { backgroundPollHeader, WorkflowListError } from '../workflows/client'

export type { ExecutorsResponse }

export function executorsRefetchInterval(current: {
  state: { status: string; data: { pollSeconds: number } | undefined }
}): number | false {
  const seconds = current.state.data?.pollSeconds
  return current.state.status === 'error' || seconds === undefined ? false : seconds * 1000
}

export async function fetchExecutors(
  background: boolean,
  signal: AbortSignal,
): Promise<ExecutorsResponse> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (background) {
    headers[backgroundPollHeader] = '1'
  }
  let response: Response
  try {
    response = await fetch('/api/executors', { headers, signal })
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    throw new WorkflowListError('network', 'The server could not be reached.')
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
    throw new WorkflowListError(body.error as ExecutorsFailure['error'], body.message)
  }
  throw new WorkflowListError('unexpected', `The server answered HTTP ${response.status}.`)
}

export function useExecutors(connectionId: string | null) {
  const lastConnection = useRef<string | null>(null)
  const userAction = useRef(false)
  const query = useQuery({
    queryKey: ['executors', connectionId],
    queryFn: ({ signal }) => {
      const background = lastConnection.current === connectionId && !userAction.current
      lastConnection.current = connectionId
      userAction.current = false
      return fetchExecutors(background, signal)
    },
    enabled: connectionId !== null,
    refetchInterval: executorsRefetchInterval,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (current) => current.state.status !== 'error',
    refetchOnReconnect: (current) => current.state.status !== 'error',
  })
  return {
    query,
    retry: () => {
      userAction.current = true
      return query.refetch()
    },
  }
}

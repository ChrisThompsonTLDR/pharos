import { useQuery } from '@tanstack/react-query'
import { useRef } from 'react'
import { fetchWorkflowDetail } from './client'

export const finishedStatuses = new Set([
  'SUCCESS',
  'ERROR',
  'CANCELLED',
  'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
])

export function useWorkflowDetail(connectionId: string | null, workflowId: string | undefined) {
  const lastKey = useRef<string | null>(null)
  const userAction = useRef(false)
  const key = ['workflow-detail', connectionId, workflowId]
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => {
      const identity = JSON.stringify(key)
      const background = lastKey.current === identity && !userAction.current
      lastKey.current = identity
      userAction.current = false
      return fetchWorkflowDetail(workflowId as string, background, signal)
    },
    enabled: connectionId !== null && workflowId !== undefined,
    refetchInterval: (current) => {
      const data = current.state.data
      if (current.state.status === 'error' || data === undefined) {
        return false
      }
      return finishedStatuses.has(data.workflow.status) ? false : data.pollSeconds * 1000
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (current) => current.state.status !== 'error',
  })
  return {
    query,
    retry: () => {
      userAction.current = true
      return query.refetch()
    },
  }
}

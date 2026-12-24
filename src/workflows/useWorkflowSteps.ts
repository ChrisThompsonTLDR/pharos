import { type InfiniteData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { fetchWorkflowSteps, type WorkflowStepsResponse } from './client'
import { finishedStatuses } from './useWorkflowDetail'

type Pages = InfiniteData<WorkflowStepsResponse, number | null>

export function useWorkflowSteps(
  connectionId: string | null,
  workflowId: string,
  workflowStatus: string,
) {
  const queryClient = useQueryClient()
  const lastKey = useRef<string | null>(null)
  const userAction = useRef(false)
  const key = ['workflow-steps', connectionId, workflowId]
  const query = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as number | null,
    queryFn: ({ pageParam, signal }): Promise<WorkflowStepsResponse> => {
      const cached = queryClient.getQueryData<Pages>(key)
      const index = cached?.pageParams.indexOf(pageParam) ?? -1
      const cachedPage = cached?.pages[index]
      if (
        !userAction.current &&
        cached !== undefined &&
        cachedPage !== undefined &&
        index < cached.pages.length - 1
      ) {
        return Promise.resolve(cachedPage)
      }
      const identity = JSON.stringify(key)
      const background = lastKey.current === identity && !userAction.current
      lastKey.current = identity
      return fetchWorkflowSteps(workflowId, pageParam, background, signal, index >= 0)
    },
    getNextPageParam: (last): number | undefined => last.next ?? undefined,
    enabled: connectionId !== null,
    refetchInterval: (current) => {
      const seconds = current.state.data?.pages[0]?.pollSeconds
      if (current.state.status === 'error' || seconds === undefined) {
        return false
      }
      return finishedStatuses.has(workflowStatus) ? false : seconds * 1000
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (current) => current.state.status !== 'error',
    refetchOnReconnect: (current) => current.state.status !== 'error',
  })
  const seenStatus = useRef(workflowStatus)
  const { refetch } = query
  useEffect(() => {
    if (seenStatus.current !== workflowStatus) {
      seenStatus.current = workflowStatus
      void refetch()
    }
  }, [workflowStatus, refetch])
  const foreground = async <T>(work: () => Promise<T>): Promise<T> => {
    userAction.current = true
    try {
      return await work()
    } finally {
      userAction.current = false
    }
  }
  return {
    query,
    loadMore: () => foreground(() => query.fetchNextPage()),
    retry: () => foreground(() => query.refetch()),
  }
}

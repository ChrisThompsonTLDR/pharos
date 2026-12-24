import {
  type InfiniteData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { formatCursor } from '../server/workflows/cursor'
import {
  fetchRelatedWorkflows,
  fetchWorkflowLineage,
  type WorkflowRelatedPageResponse,
} from './client'
import { finishedStatuses } from './useWorkflowDetail'

type Pages = InfiniteData<WorkflowRelatedPageResponse, string | null>

export function useWorkflowLineage(connectionId: string | null, workflowId: string) {
  const lastKey = useRef<string | null>(null)
  const userAction = useRef(false)
  const key = ['workflow-lineage', connectionId, workflowId]
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => {
      const identity = JSON.stringify(key)
      const background = lastKey.current === identity && !userAction.current
      lastKey.current = identity
      userAction.current = false
      return fetchWorkflowLineage(workflowId, background, signal)
    },
    enabled: connectionId !== null,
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

export function useRelatedWorkflows(
  connectionId: string | null,
  workflowId: string,
  workflowStatus: string,
  section: 'children' | 'forks',
) {
  const queryClient = useQueryClient()
  const lastKey = useRef<string | null>(null)
  const userAction = useRef(false)
  const key = [`workflow-${section}`, connectionId, workflowId]
  const query = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }): Promise<WorkflowRelatedPageResponse> => {
      const cached = queryClient.getQueryData<Pages>(key)
      const index = cached?.pageParams.indexOf(pageParam) ?? -1
      const cachedPage = cached?.pages[index]
      if (
        !userAction.current &&
        cached !== undefined &&
        cachedPage !== undefined &&
        index < cached.pages.length - 1 &&
        cachedPage.workflows.every((related) => finishedStatuses.has(related.status))
      ) {
        return Promise.resolve(cachedPage)
      }
      const identity = JSON.stringify(key)
      const background = lastKey.current === identity && !userAction.current
      lastKey.current = identity
      const withTotal = index < 0 || userAction.current
      return fetchRelatedWorkflows(workflowId, section, pageParam, background, signal, withTotal)
    },
    getNextPageParam: (last): string | undefined =>
      last.next === null ? undefined : formatCursor(last.next),
    enabled: connectionId !== null,
    refetchInterval: (current) => {
      const seconds = current.state.data?.pages[0]?.pollSeconds
      if (current.state.status === 'error' || seconds === undefined) {
        return false
      }
      const unfinished =
        !finishedStatuses.has(workflowStatus) ||
        current.state.data?.pages.some((page) =>
          page.workflows.some((related) => !finishedStatuses.has(related.status)),
        ) === true
      return unfinished ? seconds * 1000 : false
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

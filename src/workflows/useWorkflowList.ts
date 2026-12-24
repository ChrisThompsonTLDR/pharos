import { type InfiniteData, useInfiniteQuery } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import type { WorkflowFilters } from '../server/dbos/filters'
import { type Cursor, formatCursor, parseCursor } from '../server/workflows/cursor'
import type { ListParams } from '../server/workflows/listParams'
import { fetchWorkflowList, type RangeSearch, type WorkflowListResponse } from './client'

export type ListView = {
  connectionId: string | null
  range: RangeSearch
  filters: WorkflowFilters
  list: ListParams
  after: string | null
  through: string | null
}

type PageParam = { after: string | null; asOf: number | null; scanSince?: number | null }

export const maxRestoredPages = 40

function reached(row: Cursor, target: Cursor): boolean {
  return (
    row.createdAt < target.createdAt ||
    (row.createdAt === target.createdAt && row.workflowId <= target.workflowId)
  )
}

export function useWorkflowList(view: ListView, onDepth: (through: string) => void) {
  const lastKey = useRef<string | null>(null)
  const userAction = useRef(false)
  const key = ['workflows', view.connectionId, view.range, view.filters, view.list, view.after]
  const query = useInfiniteQuery({
    queryKey: key,
    initialPageParam: { after: view.after, asOf: null } as PageParam,
    queryFn: ({ pageParam, signal }): Promise<WorkflowListResponse> => {
      const identity = JSON.stringify(key)
      const background = lastKey.current === identity && !userAction.current
      lastKey.current = identity
      userAction.current = false
      return fetchWorkflowList({
        range: view.range,
        after: pageParam.after,
        asOf: pageParam.asOf,
        scanSince: pageParam.scanSince,
        total: pageParam.after === view.after && pageParam.asOf === null,
        filters: view.filters,
        list: view.list,
        background,
        signal,
      })
    },
    getNextPageParam: (last): PageParam | undefined => {
      if (last.nextOffset !== null) {
        return { after: String(last.nextOffset), asOf: last.asOfMs, scanSince: last.scanSince }
      }
      return last.next === null
        ? undefined
        : { after: formatCursor(last.next), asOf: last.asOfMs, scanSince: last.scanSince }
    },
    enabled: view.connectionId !== null,
    placeholderData: (
      previous: InfiniteData<WorkflowListResponse, PageParam> | undefined,
      previousQuery,
    ) => (previousQuery?.queryKey[1] === view.connectionId ? previous : undefined),
    refetchInterval: (current) => {
      const seconds = current.state.data?.pages[0]?.pollSeconds
      return current.state.status === 'error' || seconds === undefined ? false : seconds * 1000
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (current) => current.state.status !== 'error',
    refetchOnReconnect: (current) => current.state.status !== 'error',
  })

  const pages = query.data?.pages
  const lastRow = pages?.at(-1)?.workflows.at(-1)
  const { through } = view
  const sorted = view.list.sort !== null
  const { hasNextPage, isFetching, isError, fetchNextPage } = query
  const pageCount = pages?.length ?? 0
  useEffect(() => {
    const target = through === null ? null : parseCursor(through)
    if (
      target === null ||
      sorted ||
      lastRow === undefined ||
      !hasNextPage ||
      isFetching ||
      isError ||
      pageCount >= maxRestoredPages ||
      reached({ createdAt: lastRow.createdAt, workflowId: lastRow.id }, target)
    ) {
      return
    }
    userAction.current = true
    void fetchNextPage()
  }, [through, sorted, lastRow, hasNextPage, isFetching, isError, pageCount, fetchNextPage])

  return {
    query,
    loadMore: async () => {
      userAction.current = true
      const result = await query.fetchNextPage()
      const last = result.data?.pages.at(-1)?.workflows.at(-1)
      if (!result.isError && last !== undefined && !sorted) {
        onDepth(formatCursor({ createdAt: last.createdAt, workflowId: last.id }))
      }
    },
    retry: () => {
      userAction.current = true
      return query.refetch()
    },
  }
}

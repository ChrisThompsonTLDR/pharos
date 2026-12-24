import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import type { CommunicationPage, ValueTarget } from '../server/dbos/read'
import { WorkflowListError } from './client'
import {
  type CommunicationFirst,
  fetchCommunication,
  fetchCommunicationValue,
  fetchStreamValues,
} from './communicationClient'
import { finishedStatuses } from './useWorkflowDetail'

export function useWorkflowCommunication(
  connectionId: string | null,
  workflowId: string,
  status: string,
) {
  const lastKey = useRef<string | null>(null)
  const key = ['workflow-communication', connectionId, workflowId]
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }): Promise<CommunicationFirst> => {
      const identity = JSON.stringify(key)
      const background = lastKey.current === identity
      lastKey.current = identity
      return fetchCommunication(workflowId, background, signal)
    },
    enabled: connectionId !== null,
    refetchInterval: (current) => {
      const seconds = current.state.data?.pollSeconds
      if (current.state.status === 'error' || seconds === undefined) {
        return false
      }
      return finishedStatuses.has(status) ? false : seconds * 1000
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (current) => current.state.status !== 'error',
    refetchOnReconnect: (current) => current.state.status !== 'error',
  })
}

export function useStreamValues(
  connectionId: string | null,
  workflowId: string,
  streamKey: string,
  count: number,
) {
  return useQuery({
    queryKey: ['workflow-stream-values', connectionId, workflowId, streamKey, count],
    queryFn: () => fetchStreamValues(workflowId, streamKey, null),
    enabled: connectionId !== null,
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
  })
}

export function useCommunicationValue(
  connectionId: string | null,
  workflowId: string,
  target: ValueTarget,
  requested: boolean,
) {
  return useQuery({
    queryKey: ['workflow-communication-value', connectionId, workflowId, target],
    queryFn: ({ signal }) => fetchCommunicationValue(workflowId, target, signal),
    enabled: connectionId !== null && requested,
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
  })
}

type More<Item, Position> = {
  anchor: string
  items: Item[]
  next: Position | null
  loading: boolean
  error: WorkflowListError | null
}

export type PagedItems<Item> = {
  items: Item[]
  more: boolean
  loading: boolean
  error: WorkflowListError | null
  loadMore: () => void
}

function listError(error: unknown): WorkflowListError {
  if (error instanceof WorkflowListError) {
    return error
  }
  return new WorkflowListError(
    'unexpected',
    error instanceof Error ? error.message : 'The next page could not be loaded.',
  )
}

// `total` is the exact count the server gave, `countOf` how many of the loaded items it counts.
// When the loaded items reach the end of what the first page knew but the total says more rows
// arrived, loading continues after the last item shown.
export function usePagedItems<Item, Position>(
  base: CommunicationPage<Item, Position>,
  load: (after: Position) => Promise<CommunicationPage<Item, Position>>,
  options: {
    positionOf: (item: Item) => Position
    total: number
    countOf?: (items: Item[]) => number
  },
): PagedItems<Item> {
  const anchor = JSON.stringify(base.next)
  const [state, setState] = useState<More<Item, Position>>({
    anchor,
    items: [],
    next: base.next,
    loading: false,
    error: null,
  })
  const current: More<Item, Position> =
    state.anchor === anchor
      ? state
      : { anchor, items: [], next: base.next, loading: false, error: null }
  const items = [...base.items, ...current.items]
  const last = items.at(-1)
  const shown = options.countOf === undefined ? items.length : options.countOf(items)
  const after =
    current.next !== null
      ? current.next
      : shown < options.total && last !== undefined
        ? options.positionOf(last)
        : null
  const loadMore = () => {
    if (after === null || current.loading) {
      return
    }
    setState({ ...current, loading: true, error: null })
    load(after).then(
      (page) =>
        setState({
          anchor,
          items: [...current.items, ...page.items],
          next: page.next,
          loading: false,
          error: null,
        }),
      (error: unknown) => setState({ ...current, loading: false, error: listError(error) }),
    )
  }
  return { items, more: after !== null, loading: current.loading, error: current.error, loadMore }
}

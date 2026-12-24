import { useQuery } from '@tanstack/react-query'
import { useRef } from 'react'
import type { FilterField, WorkflowFilters } from '../server/dbos/filters'
import type { WorkflowSearch } from '../server/dbos/listOrder'
import { fetchWorkflowFacets, type RangeSearch } from './client'

export type FacetView = {
  connectionId: string | null
  range: RangeSearch
  filters: WorkflowFilters
  search: WorkflowSearch | null
  expand: readonly FilterField[]
}

export function useWorkflowFacets(view: FacetView) {
  const lastKey = useRef<string | null>(null)
  const userAction = useRef(false)
  const key = [
    'workflow-facets',
    view.connectionId,
    view.range,
    view.filters,
    view.search,
    [...view.expand].sort(),
  ]
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => {
      const identity = JSON.stringify(key)
      const background = lastKey.current === identity && !userAction.current
      lastKey.current = identity
      userAction.current = false
      return fetchWorkflowFacets({
        range: view.range,
        filters: view.filters,
        search: view.search,
        expand: view.expand,
        background,
        signal,
      })
    },
    enabled: view.connectionId !== null,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === view.connectionId ? previous : undefined,
    refetchInterval: (current) => {
      const seconds = current.state.data?.refreshSeconds
      return current.state.status === 'error' || seconds === undefined ? false : seconds * 1000
    },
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

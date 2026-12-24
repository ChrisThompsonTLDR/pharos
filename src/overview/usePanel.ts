import { useQuery } from '@tanstack/react-query'
import { useRef } from 'react'
import { WorkflowListError } from '../workflows/client'
import { fetchPanel, type OverviewRange, type Panel, type PanelResponse } from './client'

export function usePanel<P extends Panel>(
  panel: P,
  connectionId: string | null,
  range: OverviewRange,
) {
  const lastKey = useRef<string | null>(null)
  const userAction = useRef(false)
  const key = ['overview', panel, connectionId, range]
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }): Promise<PanelResponse<P>> => {
      const identity = JSON.stringify(key)
      const background = lastKey.current === identity && !userAction.current
      lastKey.current = identity
      userAction.current = false
      return fetchPanel({ panel, range, background, signal })
    },
    enabled: connectionId !== null,
    refetchInterval: (current) => {
      const seconds = current.state.data?.refreshSeconds
      return current.state.status === 'error' || seconds === undefined ? false : seconds * 1000
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (current) => current.state.status !== 'error',
    refetchOnReconnect: (current) => current.state.status !== 'error',
  })
  const failure = query.error instanceof WorkflowListError ? query.error : undefined
  if (query.error !== null && failure === undefined) {
    throw query.error
  }
  return {
    query,
    failure,
    retry: () => {
      userAction.current = true
      return query.refetch()
    },
  }
}

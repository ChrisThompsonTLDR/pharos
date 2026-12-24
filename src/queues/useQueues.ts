import { useQuery } from '@tanstack/react-query'
import { useRef } from 'react'
import { fetchQueues } from './client'

export const queuesKey = 'queues'

export function useQueues(connectionId: string | null) {
  const lastKey = useRef<string | null>(null)
  const userAction = useRef(false)
  const key = [queuesKey, connectionId]
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => {
      const identity = JSON.stringify(key)
      const background = lastKey.current === identity && !userAction.current
      lastKey.current = identity
      userAction.current = false
      return fetchQueues({ background, signal })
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
  return {
    query,
    retry: () => {
      userAction.current = true
      return query.refetch()
    },
  }
}

import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { fetchPayloadBody, fetchWorkflowPayloads } from './client'

export function useWorkflowPayloads(
  connectionId: string | null,
  workflowId: string,
  status: string,
) {
  const loadedFor = useRef<string | null>(null)
  const seenStatus = useRef(status)
  const identity = `${connectionId}:${workflowId}`
  const query = useQuery({
    queryKey: ['workflow-payloads', connectionId, workflowId],
    queryFn: async ({ signal }) => {
      const reply = await fetchWorkflowPayloads(workflowId, loadedFor.current === identity, signal)
      loadedFor.current = identity
      return reply
    },
    enabled: connectionId !== null,
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
  })
  const refetch = query.refetch
  useEffect(() => {
    if (seenStatus.current !== status) {
      seenStatus.current = status
      void refetch()
    }
  }, [status, refetch])
  return query
}

export function usePayloadBody(
  connectionId: string | null,
  workflowId: string,
  side: 'input' | 'output',
  requested: boolean,
) {
  return useQuery({
    queryKey: ['workflow-payload-body', connectionId, workflowId, side],
    queryFn: ({ signal }) => fetchPayloadBody(workflowId, side, signal),
    enabled: connectionId !== null && requested,
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
  })
}

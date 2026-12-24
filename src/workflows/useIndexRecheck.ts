import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { IndexRecheckResponse } from '../server/indexes/endpoints'

export async function postIndexRecheck(csrfToken: string | null): Promise<IndexRecheckResponse> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (csrfToken !== null) {
    headers['x-csrf-token'] = csrfToken
  }
  const response = await fetch('/api/index-coverage/recheck', { method: 'POST', headers })
  if (response.ok) {
    return (await response.json()) as IndexRecheckResponse
  }
  const body: unknown = await response.json().catch(() => null)
  if (
    typeof body === 'object' &&
    body !== null &&
    'message' in body &&
    typeof body.message === 'string'
  ) {
    throw new Error(body.message)
  }
  throw new Error(`The server answered HTTP ${response.status}.`)
}

export function useIndexRecheck(csrfToken: string | null) {
  const queryClient = useQueryClient()
  const mutation = useMutation({
    mutationFn: () => postIndexRecheck(csrfToken),
    onSuccess: async () => {
      await Promise.all([
        queryClient.resetQueries({ queryKey: ['workflows'] }),
        queryClient.resetQueries({ queryKey: ['workflow-facets'] }),
      ])
    },
  })
  return {
    recheck: () => mutation.mutate(),
    rechecking: mutation.isPending,
    recheckError: mutation.error === null ? null : mutation.error.message,
  }
}

import type { QueryClient } from '@tanstack/react-query'

const relatedRoots = ['workflow-children', 'workflow-forks', 'workflow-lineage'] as const

export function invalidateRelated(queryClient: QueryClient): Promise<unknown> {
  return Promise.all(
    relatedRoots.map((root) => queryClient.invalidateQueries({ queryKey: [root] })),
  )
}

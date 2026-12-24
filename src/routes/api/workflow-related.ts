import { createFileRoute } from '@tanstack/react-router'
import { getDetailDeps } from '../../server/runtime'
import { relatedEndpoint } from '../../server/workflows/endpoints'

export const Route = createFileRoute('/api/workflow-related')({
  server: {
    handlers: {
      GET: ({ request }) => relatedEndpoint(getDetailDeps(), request),
    },
  },
})

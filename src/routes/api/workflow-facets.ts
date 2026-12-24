import { createFileRoute } from '@tanstack/react-router'
import { getConnectionDeps } from '../../server/runtime'
import { facetsEndpoint } from '../../server/workflows/facets'

export const Route = createFileRoute('/api/workflow-facets')({
  server: {
    handlers: {
      GET: ({ request }) => facetsEndpoint(getConnectionDeps(), request),
    },
  },
})

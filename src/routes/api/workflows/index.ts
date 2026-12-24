import { createFileRoute } from '@tanstack/react-router'
import { getConnectionDeps } from '../../../server/runtime'
import { listEndpoint } from '../../../server/workflows/endpoints'

export const Route = createFileRoute('/api/workflows/')({
  server: {
    handlers: {
      GET: ({ request }) => listEndpoint(getConnectionDeps(), request),
    },
  },
})

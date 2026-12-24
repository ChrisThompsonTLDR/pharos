import { createFileRoute } from '@tanstack/react-router'
import { createEndpoint, listEndpoint } from '../../../server/connections/endpoints'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/connections/')({
  server: {
    handlers: {
      GET: ({ request }) => listEndpoint(getConnectionDeps(), request),
      POST: ({ request }) => createEndpoint(getConnectionDeps(), request),
    },
  },
})

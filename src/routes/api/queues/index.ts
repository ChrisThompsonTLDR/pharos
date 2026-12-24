import { createFileRoute } from '@tanstack/react-router'
import { listEndpoint } from '../../../server/queues/endpoints'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/queues/')({
  server: {
    handlers: {
      GET: ({ request }) => listEndpoint(getConnectionDeps(), request),
    },
  },
})

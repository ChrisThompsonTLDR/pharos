import { createFileRoute } from '@tanstack/react-router'
import { getConnectionDeps } from '../../../server/runtime'
import { listEndpoint } from '../../../server/schedules/endpoints'

export const Route = createFileRoute('/api/schedules/')({
  server: {
    handlers: {
      GET: ({ request }) => listEndpoint(getConnectionDeps(), request),
    },
  },
})

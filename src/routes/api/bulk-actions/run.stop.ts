import { createFileRoute } from '@tanstack/react-router'
import { bulkStopEndpoint } from '../../../server/actions/bulk'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/bulk-actions/run/stop')({
  server: {
    handlers: {
      POST: ({ request }) => bulkStopEndpoint(getConnectionDeps(), request),
    },
  },
})

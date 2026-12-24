import { createFileRoute } from '@tanstack/react-router'
import { bulkRunEndpoint } from '../../../server/actions/bulk'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/bulk-actions/run')({
  server: {
    handlers: {
      GET: ({ request }) => bulkRunEndpoint(getConnectionDeps(), request),
    },
  },
})

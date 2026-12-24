import { createFileRoute } from '@tanstack/react-router'
import { bulkStartEndpoint } from '../../../server/actions/bulk'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/bulk-actions/$action/start')({
  server: {
    handlers: {
      POST: ({ request, params }) => bulkStartEndpoint(getConnectionDeps(), request, params.action),
    },
  },
})

import { createFileRoute } from '@tanstack/react-router'
import { bulkScopeEndpoint } from '../../../server/actions/bulk'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/bulk-actions/$action/scope')({
  server: {
    handlers: {
      POST: ({ request, params }) => bulkScopeEndpoint(getConnectionDeps(), request, params.action),
    },
  },
})

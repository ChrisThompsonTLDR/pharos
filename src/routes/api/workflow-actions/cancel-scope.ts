import { createFileRoute } from '@tanstack/react-router'
import { cancelScopeEndpoint } from '../../../server/actions/cancel'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/workflow-actions/cancel-scope')({
  server: {
    handlers: {
      GET: ({ request }) => cancelScopeEndpoint(getConnectionDeps(), request),
    },
  },
})

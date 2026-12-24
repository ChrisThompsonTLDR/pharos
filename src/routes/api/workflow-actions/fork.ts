import { createFileRoute } from '@tanstack/react-router'
import { forkEndpoint, forkScopeEndpoint } from '../../../server/actions/fork'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/workflow-actions/fork')({
  server: {
    handlers: {
      GET: ({ request }) => forkScopeEndpoint(getConnectionDeps(), request),
      POST: ({ request }) => forkEndpoint(getConnectionDeps(), request),
    },
  },
})

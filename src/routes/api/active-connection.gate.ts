import { createFileRoute } from '@tanstack/react-router'
import { activeGateEndpoint } from '../../server/connections/endpoints'
import { getConnectionDeps } from '../../server/runtime'

export const Route = createFileRoute('/api/active-connection/gate')({
  server: {
    handlers: {
      GET: ({ request }) => activeGateEndpoint(getConnectionDeps(), request),
    },
  },
})

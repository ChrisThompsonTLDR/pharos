import { createFileRoute } from '@tanstack/react-router'
import { activeEndpoint } from '../../server/connections/endpoints'
import { getConnectionDeps } from '../../server/runtime'

export const Route = createFileRoute('/api/active-connection')({
  server: {
    handlers: { PUT: ({ request }) => activeEndpoint(getConnectionDeps(), request) },
  },
})

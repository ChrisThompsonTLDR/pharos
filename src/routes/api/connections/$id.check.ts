import { createFileRoute } from '@tanstack/react-router'
import { checkEndpoint } from '../../../server/connections/endpoints'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/connections/$id/check')({
  server: {
    handlers: {
      POST: ({ params }) => checkEndpoint(getConnectionDeps(), params.id),
    },
  },
})

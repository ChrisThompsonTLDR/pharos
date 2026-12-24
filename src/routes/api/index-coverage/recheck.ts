import { createFileRoute } from '@tanstack/react-router'
import { recheckEndpoint } from '../../../server/indexes/endpoints'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/index-coverage/recheck')({
  server: {
    handlers: {
      POST: ({ request }) => recheckEndpoint(getConnectionDeps(), request),
    },
  },
})

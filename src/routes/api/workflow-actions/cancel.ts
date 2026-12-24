import { createFileRoute } from '@tanstack/react-router'
import { cancelEndpoint } from '../../../server/actions/cancel'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/workflow-actions/cancel')({
  server: {
    handlers: {
      POST: ({ request }) => cancelEndpoint(getConnectionDeps(), request),
    },
  },
})

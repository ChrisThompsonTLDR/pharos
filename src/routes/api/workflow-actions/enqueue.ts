import { createFileRoute } from '@tanstack/react-router'
import { enqueueContextEndpoint, enqueueEndpoint } from '../../../server/actions/enqueue'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/workflow-actions/enqueue')({
  server: {
    handlers: {
      GET: ({ request }) => enqueueContextEndpoint(getConnectionDeps(), request),
      POST: ({ request }) => enqueueEndpoint(getConnectionDeps(), request),
    },
  },
})

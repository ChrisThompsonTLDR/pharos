import { createFileRoute } from '@tanstack/react-router'
import { registerQueueEndpoint } from '../../../server/actions/queues'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/queue-actions/register')({
  server: {
    handlers: {
      POST: ({ request }) => registerQueueEndpoint(getConnectionDeps(), request),
    },
  },
})

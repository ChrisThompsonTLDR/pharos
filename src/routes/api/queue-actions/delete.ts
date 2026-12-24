import { createFileRoute } from '@tanstack/react-router'
import { deleteQueueEndpoint } from '../../../server/actions/queues'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/queue-actions/delete')({
  server: {
    handlers: {
      POST: ({ request }) => deleteQueueEndpoint(getConnectionDeps(), request),
    },
  },
})

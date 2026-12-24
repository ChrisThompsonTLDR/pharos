import { createFileRoute } from '@tanstack/react-router'
import { deleteQueueScopeEndpoint } from '../../../server/actions/queues'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/queue-actions/delete-scope')({
  server: {
    handlers: {
      GET: ({ request }) => deleteQueueScopeEndpoint(getConnectionDeps(), request),
    },
  },
})

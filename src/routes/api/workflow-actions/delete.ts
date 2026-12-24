import { createFileRoute } from '@tanstack/react-router'
import { deleteEndpoint } from '../../../server/actions/delete'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/workflow-actions/delete')({
  server: {
    handlers: {
      POST: ({ request }) => deleteEndpoint(getConnectionDeps(), request),
    },
  },
})

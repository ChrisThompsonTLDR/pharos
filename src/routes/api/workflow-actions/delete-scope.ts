import { createFileRoute } from '@tanstack/react-router'
import { deleteScopeEndpoint } from '../../../server/actions/delete'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/workflow-actions/delete-scope')({
  server: {
    handlers: {
      GET: ({ request }) => deleteScopeEndpoint(getConnectionDeps(), request),
    },
  },
})

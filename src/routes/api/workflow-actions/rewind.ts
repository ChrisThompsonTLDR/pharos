import { createFileRoute } from '@tanstack/react-router'
import { restartEndpoint, restartScopeEndpoint } from '../../../server/actions/restart'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/workflow-actions/rewind')({
  server: {
    handlers: {
      GET: ({ request }) => restartScopeEndpoint('rewind', getConnectionDeps(), request),
      POST: ({ request }) => restartEndpoint('rewind', getConnectionDeps(), request),
    },
  },
})

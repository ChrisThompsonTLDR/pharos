import { createFileRoute } from '@tanstack/react-router'
import { restartEndpoint, restartScopeEndpoint } from '../../../server/actions/restart'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/workflow-actions/resume')({
  server: {
    handlers: {
      GET: ({ request }) => restartScopeEndpoint('resume', getConnectionDeps(), request),
      POST: ({ request }) => restartEndpoint('resume', getConnectionDeps(), request),
    },
  },
})

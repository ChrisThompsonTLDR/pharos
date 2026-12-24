import { createFileRoute } from '@tanstack/react-router'
import { sendEndpoint } from '../../../server/actions/send'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/workflow-actions/send')({
  server: {
    handlers: {
      POST: ({ request }) => sendEndpoint(getConnectionDeps(), request),
    },
  },
})

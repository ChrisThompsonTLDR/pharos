import { createFileRoute } from '@tanstack/react-router'
import { getDetailDeps } from '../../server/runtime'
import { communicationValueEndpoint } from '../../server/workflows/communication'

export const Route = createFileRoute('/api/workflow-communication-value')({
  server: {
    handlers: {
      GET: ({ request }) => communicationValueEndpoint(getDetailDeps(), request),
    },
  },
})

import { createFileRoute } from '@tanstack/react-router'
import { getDetailDeps } from '../../server/runtime'
import { communicationEndpoint } from '../../server/workflows/communication'

export const Route = createFileRoute('/api/workflow-communication')({
  server: {
    handlers: {
      GET: ({ request }) => communicationEndpoint(getDetailDeps(), request),
    },
  },
})

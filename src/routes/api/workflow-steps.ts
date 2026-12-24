import { createFileRoute } from '@tanstack/react-router'
import { getDetailDeps } from '../../server/runtime'
import { stepsEndpoint } from '../../server/workflows/endpoints'

export const Route = createFileRoute('/api/workflow-steps')({
  server: {
    handlers: {
      GET: ({ request }) => stepsEndpoint(getDetailDeps(), request),
    },
  },
})

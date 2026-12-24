import { createFileRoute } from '@tanstack/react-router'
import { getDetailDeps } from '../../server/runtime'
import { payloadsEndpoint } from '../../server/workflows/endpoints'

export const Route = createFileRoute('/api/workflow-payloads')({
  server: {
    handlers: {
      GET: ({ request }) => payloadsEndpoint(getDetailDeps(), request),
    },
  },
})

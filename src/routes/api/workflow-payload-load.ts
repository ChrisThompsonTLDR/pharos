import { createFileRoute } from '@tanstack/react-router'
import { getDetailDeps } from '../../server/runtime'
import { payloadLoadEndpoint } from '../../server/workflows/endpoints'

export const Route = createFileRoute('/api/workflow-payload-load')({
  server: {
    handlers: {
      GET: ({ request }) => payloadLoadEndpoint(getDetailDeps(), request),
    },
  },
})

import { createFileRoute } from '@tanstack/react-router'
import { getDetailDeps } from '../../server/runtime'
import { detailEndpoint } from '../../server/workflows/endpoints'

export const Route = createFileRoute('/api/workflow-detail')({
  server: {
    handlers: {
      GET: ({ request }) => detailEndpoint(getDetailDeps(), request),
    },
  },
})

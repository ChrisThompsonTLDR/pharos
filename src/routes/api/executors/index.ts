import { createFileRoute } from '@tanstack/react-router'
import { executorsEndpoint } from '../../../server/executors/endpoints'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/executors/')({
  server: {
    handlers: {
      GET: ({ request }) => executorsEndpoint(getConnectionDeps(), request),
    },
  },
})

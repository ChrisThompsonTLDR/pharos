import { createFileRoute } from '@tanstack/react-router'
import { deleteEndpoint, readEndpoint, updateEndpoint } from '../../../server/connections/endpoints'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/connections/$id')({
  server: {
    handlers: {
      GET: ({ params }) => readEndpoint(getConnectionDeps(), params.id),
      PUT: ({ request, params }) => updateEndpoint(getConnectionDeps(), request, params.id),
      DELETE: ({ request, params }) => deleteEndpoint(getConnectionDeps(), request, params.id),
    },
  },
})

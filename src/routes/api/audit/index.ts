import { createFileRoute } from '@tanstack/react-router'
import { auditLogEndpoint } from '../../../server/audit/endpoints'
import { getAuthDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/audit/')({
  server: {
    handlers: {
      GET: ({ request }) => auditLogEndpoint(getAuthDeps(), request),
    },
  },
})

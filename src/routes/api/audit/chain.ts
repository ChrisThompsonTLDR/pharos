import { createFileRoute } from '@tanstack/react-router'
import { auditChainEndpoint } from '../../../server/audit/endpoints'
import { getAuthDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/audit/chain')({
  server: {
    handlers: {
      GET: () => auditChainEndpoint(getAuthDeps()),
    },
  },
})

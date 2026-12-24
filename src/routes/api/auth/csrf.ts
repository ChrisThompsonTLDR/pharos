import { createFileRoute } from '@tanstack/react-router'
import { csrfEndpoint } from '../../../server/auth/endpoints'
import { getAuthDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/auth/csrf')({
  server: { handlers: { GET: () => csrfEndpoint(getAuthDeps()) } },
})

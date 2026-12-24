import { createFileRoute } from '@tanstack/react-router'
import { sessionEndpoint } from '../../../server/auth/endpoints'
import { getAuthDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/auth/session')({
  server: { handlers: { GET: ({ request }) => sessionEndpoint(getAuthDeps(), request) } },
})

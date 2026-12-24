import { createFileRoute } from '@tanstack/react-router'
import { logoutEndpoint } from '../../../server/auth/endpoints'
import { getAuthDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/auth/logout')({
  server: { handlers: { POST: ({ request }) => logoutEndpoint(getAuthDeps(), request) } },
})

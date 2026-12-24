import { createFileRoute } from '@tanstack/react-router'
import { loginEndpoint } from '../../../server/auth/endpoints'
import { getAuthDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/auth/login')({
  server: { handlers: { POST: ({ request }) => loginEndpoint(getAuthDeps(), request) } },
})

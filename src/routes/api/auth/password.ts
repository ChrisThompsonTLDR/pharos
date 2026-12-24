import { createFileRoute } from '@tanstack/react-router'
import { changePasswordEndpoint } from '../../../server/auth/endpoints'
import { getAuthDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/auth/password')({
  server: { handlers: { POST: ({ request }) => changePasswordEndpoint(getAuthDeps(), request) } },
})

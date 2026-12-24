import { createFileRoute } from '@tanstack/react-router'
import { createUserEndpoint, listUsersEndpoint } from '../../../server/auth/user-endpoints'
import { getAuthDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/users/')({
  server: {
    handlers: {
      GET: () => listUsersEndpoint(getAuthDeps()),
      POST: ({ request }) => createUserEndpoint(getAuthDeps(), request),
    },
  },
})

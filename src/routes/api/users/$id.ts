import { createFileRoute } from '@tanstack/react-router'
import { deleteUserEndpoint, updateUserEndpoint } from '../../../server/auth/user-endpoints'
import { getAuthDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/users/$id')({
  server: {
    handlers: {
      PATCH: ({ request, params }) => updateUserEndpoint(getAuthDeps(), request, params.id),
      DELETE: ({ request, params }) => deleteUserEndpoint(getAuthDeps(), request, params.id),
    },
  },
})

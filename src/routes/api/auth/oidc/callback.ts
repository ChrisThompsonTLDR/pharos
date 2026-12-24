import { createFileRoute } from '@tanstack/react-router'
import { oidcCallbackEndpoint } from '../../../../server/auth/oidc-endpoints'
import { getAuthDeps } from '../../../../server/runtime'

export const Route = createFileRoute('/api/auth/oidc/callback')({
  server: { handlers: { GET: ({ request }) => oidcCallbackEndpoint(getAuthDeps(), request) } },
})

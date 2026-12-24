import { createFileRoute } from '@tanstack/react-router'
import { oidcLoginEndpoint } from '../../../../server/auth/oidc-endpoints'
import { getAuthDeps } from '../../../../server/runtime'

export const Route = createFileRoute('/api/auth/oidc/login')({
  server: { handlers: { GET: ({ request }) => oidcLoginEndpoint(getAuthDeps(), request) } },
})

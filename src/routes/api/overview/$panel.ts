import { createFileRoute } from '@tanstack/react-router'
import { panelEndpoint } from '../../../server/overview/endpoints'
import { getOverviewDeps } from '../../../server/overview/runtime'

export const Route = createFileRoute('/api/overview/$panel')({
  server: {
    handlers: {
      GET: ({ request, params }) => panelEndpoint(getOverviewDeps(), request, params.panel),
    },
  },
})

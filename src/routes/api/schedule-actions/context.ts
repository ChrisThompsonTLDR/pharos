import { createFileRoute } from '@tanstack/react-router'
import { scheduleContextEndpoint } from '../../../server/actions/schedules'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/schedule-actions/context')({
  server: {
    handlers: {
      GET: ({ request }) => scheduleContextEndpoint(getConnectionDeps(), request),
    },
  },
})

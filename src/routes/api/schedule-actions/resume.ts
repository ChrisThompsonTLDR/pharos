import { createFileRoute } from '@tanstack/react-router'
import { scheduleActionEndpoint } from '../../../server/actions/schedules'
import { getConnectionDeps } from '../../../server/runtime'

export const Route = createFileRoute('/api/schedule-actions/resume')({
  server: {
    handlers: {
      POST: ({ request }) => scheduleActionEndpoint('resume', getConnectionDeps(), request),
    },
  },
})

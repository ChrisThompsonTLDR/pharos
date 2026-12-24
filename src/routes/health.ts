import { createFileRoute } from '@tanstack/react-router'
import { health } from '../server/runtime'

export const Route = createFileRoute('/health')({
  server: {
    handlers: {
      GET: () => {
        const { status, body } = health.check()
        return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
      },
    },
  },
})

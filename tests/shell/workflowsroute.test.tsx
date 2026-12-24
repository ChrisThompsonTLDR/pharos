import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { renderToString } from 'react-dom/server'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/auth/session', () => ({
  loadSession: async () => ({
    user: { username: 'ada', role: 'admin' },
    csrfToken: 'token',
    authMode: 'password',
  }),
  signOut: async () => undefined,
}))

vi.mock('../../src/connections/client', () => ({
  loadConnections: async () => ({ connections: [], activeId: null, pollListSeconds: 30 }),
  loadActiveGate: async () => ({ state: 'none' }),
  switchConnection: async () => undefined,
}))

const COLD_IMPORT_TIMEOUT_MS = 60_000

describe('the Workflows route with no active connection', () => {
  let routeTree: typeof import('../../src/routeTree.gen').routeTree

  beforeAll(async () => {
    // Importing the whole route tree is slow on a cold runner, so it gets its own budget.
    routeTree = (await import('../../src/routeTree.gen')).routeTree
  }, COLD_IMPORT_TIMEOUT_MS)

  it('shows the no-connection state with a link to Manage connections', async () => {
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ['/workflows'] }),
    })
    await router.load()
    const html = renderToString(<RouterProvider router={router} />)
    expect(html).toContain('No DBOS connection is active')
    expect(html).toMatch(/<a [^>]*href="\/connections"[^>]*>Manage connections<\/a>/)
  })
})

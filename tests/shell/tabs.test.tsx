import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Header } from '../../src/components/shell/Header'
import { PLACEHOLDER_SESSION } from '../../src/components/shell/placeholderSession'
import { TopTabs } from '../../src/components/shell/TopTabs'
import { type Role, tabsFor } from '../../src/components/shell/tabs'

async function renderTabs(role: Role, path: string) {
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <TopTabs role={role} />
        <Outlet />
      </>
    ),
  })
  const routes = [
    '/',
    '/workflows',
    '/queues',
    '/schedules',
    '/executors',
    '/audit-log',
    '/users',
  ].map((to) => createRoute({ getParentRoute: () => rootRoute, path: to }))
  const router = createRouter({
    routeTree: rootRoute.addChildren(routes),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  await router.load()
  return renderToString(<RouterProvider router={router} />)
}

describe('top tabs', () => {
  it('shows seven tabs to an admin in order', async () => {
    const html = await renderTabs('admin', '/')
    const labels = [...html.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map((m) => m[1])
    expect(labels).toEqual([
      'Overview',
      'Workflows',
      'Queues',
      'Schedules',
      'Executors',
      'Audit log',
      'Users',
    ])
  })

  it.each(['viewer', 'operator'] as const)(
    'hides the Audit log and Users tabs from a %s',
    async (role) => {
      const html = await renderTabs(role, '/')
      expect(html).not.toContain('Audit log')
      expect(html).not.toContain('Users')
      expect(tabsFor(role).map((tab) => tab.label)).toEqual([
        'Overview',
        'Workflows',
        'Queues',
        'Schedules',
        'Executors',
      ])
    },
  )

  it('marks only the current tab', async () => {
    const html = await renderTabs('admin', '/queues')
    const current = [...html.matchAll(/<a [^>]*aria-current="page"[^>]*>([^<]+)<\/a>/g)].map(
      (m) => m[1],
    )
    expect(current).toEqual(['Queues'])
  })
})

describe('header', () => {
  const noop = () => undefined
  const html = renderToString(
    <Header
      connections={PLACEHOLDER_SESSION.connections}
      connection={PLACEHOLDER_SESSION.connections[0] as string}
      onConnectionChange={noop}
      applications={PLACEHOLDER_SESSION.applications}
      application=""
      onApplicationChange={noop}
      range="24h"
      onRangeChange={noop}
      refreshLabel="every 5 s"
      user={{ name: 'alice', role: 'operator' }}
    />,
  ).replaceAll('<!-- -->', '')

  it('carries the connection, application filter, time range, refresh indicator and user with role', () => {
    expect(html).toContain('prod-orders (schema 132)')
    expect(html).toContain('All applications')
    expect(html).toContain('last 24h')
    expect(html).toContain('every 5 s')
    expect(html).toContain('alice')
    expect(html).toContain('operator')
  })
})

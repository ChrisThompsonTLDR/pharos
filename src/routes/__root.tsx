import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createRootRoute,
  HeadContent,
  Outlet,
  redirect,
  Scripts,
  useLocation,
  useNavigate,
  useRouteContext,
  useRouter,
  useSearch,
} from '@tanstack/react-router'
import { useState } from 'react'
import { loadSession, type SessionView, signOut } from '../auth/session'
import { AppShell, type ShellSession } from '../components/shell/AppShell'
import { type BlockedGate, ConnectionGateNotice } from '../components/shell/ConnectionGateNotice'
import { PLACEHOLDER_SESSION } from '../components/shell/placeholderSession'
import type { Role } from '../components/shell/tabs'
import {
  type ActiveGate,
  type ConnectionsView,
  loadActiveGate,
  loadConnections,
  switchConnection,
} from '../connections/client'
import { needsGate } from '../connections/gatePolicy'
import { unindexedLimitMessage } from '../server/dbos/filters'
import { containsLimitMessage, prefixLimitMessage } from '../server/dbos/listOrder'
import { InvalidRangeError, parseRange, type RangeRequest } from '../server/dbos/range'
import { contentSecurityPolicy, cspHeaderName } from '../server/securityHeaders'
import appCss from '../styles.css?url'
import { setApplication } from '../workflows/filterSearch'
import { type WorkflowScope, WorkflowScopeContext } from '../workflows/workflowScope'

function blocked(gate: ActiveGate | null): BlockedGate | null {
  return gate !== null && gate.state !== 'none' && gate.state !== 'ok' ? gate : null
}

type RangeSearch = { range?: string; from?: number; to?: number }

function textOf(search: Record<string, unknown>, name: string): string | undefined {
  const value = search[name]
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new InvalidRangeError(`${name} must be text or a number`)
  }
  return String(value)
}

function rangeSearch(search: Record<string, unknown>): RangeSearch {
  const range = textOf(search, 'range')
  const from = textOf(search, 'from')
  const to = textOf(search, 'to')
  const parsed = parseRange({ range, from, to })
  return parsed.kind === 'custom'
    ? { range: 'custom', from: parsed.fromMs, to: parsed.toMs }
    : range === undefined
      ? {}
      : { range: parsed.preset }
}

const description = 'A self-hosted web UI to see and control DBOS Transact workflows.'

export const Route = createRootRoute({
  validateSearch: rangeSearch,
  beforeLoad: async ({ location }) => {
    const session = await loadSession()
    if (session.user === null && location.pathname !== '/login') {
      throw redirect({ to: '/login', search: { next: location.href } })
    }
    const connections = session.user === null ? null : await loadConnections()
    const activeGate =
      connections !== null && needsGate(location.pathname) ? await loadActiveGate() : null
    return { session, connections, activeGate }
  },
  headers: ({ ssr }) =>
    ssr?.nonce === undefined ? undefined : { [cspHeaderName]: contentSecurityPolicy(ssr.nonce) },
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: 'Pharos' },
      { name: 'description', content: description },
      { property: 'og:type', content: 'website' },
      { property: 'og:site_name', content: 'Pharos' },
      { property: 'og:title', content: 'Pharos' },
      { property: 'og:description', content: description },
      { property: 'og:image', content: 'https://pharos.foo/img/social-card.png' },
      { property: 'og:image:width', content: '1200' },
      { property: 'og:image:height', content: '630' },
      {
        property: 'og:image:alt',
        content:
          'The Pharos lighthouse and the line Every DBOS workflow, in one view, next to the workflow list of the app.',
      },
      { name: 'twitter:card', content: 'summary_large_image' },
    ],
    links: [
      { rel: 'stylesheet', href: appCss },
      {
        rel: 'icon',
        type: 'image/svg+xml',
        href: '/pharos-mark.svg',
        media: '(prefers-color-scheme: light)',
      },
      {
        rel: 'icon',
        type: 'image/svg+xml',
        href: '/pharos-mark-dark.svg',
        media: '(prefers-color-scheme: dark)',
      },
      { rel: 'icon', type: 'image/png', sizes: '32x32', href: '/favicon-32.png' },
      { rel: 'apple-touch-icon', sizes: '180x180', href: '/apple-touch-icon.png' },
    ],
  }),
  component: RootComponent,
})

function shellSession(
  session: SessionView,
  connections: ConnectionsView,
  onSwitch: (id: string) => Promise<void>,
  connectionError: string | undefined,
  range: RangeRequest,
  onRangeChange: (range: RangeRequest) => void,
  scope: Partial<ShellSession>,
  rangeIsPanelDefault: boolean,
  pathname: string,
) {
  const user = session.user
  if (user === null) {
    throw new Error('the shell needs a signed-in user')
  }
  const { csrfToken } = session
  return {
    ...PLACEHOLDER_SESSION,
    pathname,
    refreshLabel: `every ${connections.pollListSeconds} s`,
    range,
    rangeIsPanelDefault,
    onRangeChange,
    ...scope,
    connections: connections.connections.map((connection) => connection.name),
    activeConnection: connections.connections.find((c) => c.id === connections.activeId)?.name,
    onConnectionChange: (name: string) => {
      const target = connections.connections.find((connection) => connection.name === name)
      if (target === undefined) {
        throw new Error(`there is no connection named ${name}`)
      }
      void onSwitch(target.id)
    },
    connectionError,
    canManageConnections: user.role === 'admin',
    user: { name: user.username, role: user.role as Role },
    noAuth: session.authMode === 'insecure-no-auth',
    accountHref: session.authMode === 'local' ? '/account' : undefined,
    onSignOut:
      session.authMode !== 'insecure-no-auth' && csrfToken !== null
        ? () => signOut(csrfToken)
        : undefined,
  }
}

function RootComponent() {
  const { session, connections, activeGate } = useRouteContext({ from: '__root__' })
  const gate = blocked(activeGate)
  const router = useRouter()
  const navigate = useNavigate()
  const search = useSearch({ from: '__root__' })
  const { pathname } = useLocation()
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  )
  const range = parseRange({
    range: search.range,
    from: search.from === undefined ? undefined : String(search.from),
    to: search.to === undefined ? undefined : String(search.to),
  })
  function onRangeChange(next: RangeRequest) {
    void navigate({
      to: '.',
      search: (previous: Record<string, unknown>) => ({
        ...previous,
        after: undefined,
        through: undefined,
        ...(next.kind === 'custom'
          ? { range: 'custom', from: next.fromMs, to: next.toMs }
          : { range: next.preset, from: undefined, to: undefined }),
      }),
    })
  }
  const [workflowScope, setWorkflowScope] = useState<WorkflowScope | null>(null)
  const limitedBy = workflowScope?.limitedBy ?? []
  const containsLimit = workflowScope?.containsLimit ?? null
  const searchBounded = workflowScope?.searchBounded ?? false
  const scan = workflowScope?.scan ?? null
  const rangeLimitNotes = [
    ...(containsLimit !== null ? [containsLimitMessage(containsLimit)] : []),
    ...(containsLimit === null && searchBounded ? [prefixLimitMessage(scan)] : []),
    ...(containsLimit === null && limitedBy.length > 0
      ? [unindexedLimitMessage(limitedBy, scan)]
      : []),
  ]
  const scope: Partial<ShellSession> = {
    applications: workflowScope?.applications ?? [],
    application: workflowScope?.application ?? '',
    applicationsNote: workflowScope?.applicationsNote ?? undefined,
    applicationDisabled: workflowScope === null,
    onApplicationChange: (name: string) =>
      void navigate({
        to: '.',
        search: (previous: Record<string, unknown>) => ({ ...previous, ...setApplication(name) }),
      }),
    disabledRanges: containsLimit !== null ? ['24h', '7d'] : [],
    rangeLimitNote: rangeLimitNotes.length === 0 ? undefined : rangeLimitNotes.join(' '),
  }
  const [switchError, setSwitchError] = useState<string | undefined>(undefined)
  async function onSwitch(id: string) {
    try {
      await switchConnection(session.csrfToken, id)
      setSwitchError(undefined)
    } catch (failure) {
      setSwitchError(failure instanceof Error ? failure.message : String(failure))
    }
    await router.invalidate()
  }
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body className="min-h-screen">
        <QueryClientProvider client={queryClient}>
          <WorkflowScopeContext.Provider value={setWorkflowScope}>
            {session.user === null || connections === null ? (
              <Outlet />
            ) : (
              <AppShell
                session={shellSession(
                  session,
                  connections,
                  onSwitch,
                  switchError,
                  range,
                  onRangeChange,
                  scope,
                  pathname === '/' && search.range === undefined,
                  pathname,
                )}
              >
                {gate === null ? <Outlet /> : <ConnectionGateNotice gate={gate} />}
              </AppShell>
            )}
          </WorkflowScopeContext.Provider>
        </QueryClientProvider>
        <Scripts />
      </body>
    </html>
  )
}

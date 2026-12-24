import { type ReactNode, useState } from 'react'
import type { RangeRequest } from '../../server/dbos/range'
import { type CustomRange, Header, type TimeRange } from './Header'
import { NoAuthBanner } from './NoAuthBanner'
import { applicationChoices, headerScopeFor } from './scope'
import { TopTabs } from './TopTabs'
import type { Role } from './tabs'

export type ShellSession = {
  connections: string[]
  activeConnection?: string
  onConnectionChange?: (connection: string) => void
  canManageConnections?: boolean
  connectionError?: string
  applications: string[]
  application?: string
  onApplicationChange?: (application: string) => void
  applicationDisabled?: boolean
  applicationsNote?: string
  disabledRanges?: readonly TimeRange[]
  rangeLimitNote?: string
  pathname: string
  refreshLabel: string
  range?: RangeRequest
  rangeIsPanelDefault?: boolean
  onRangeChange?: (range: RangeRequest) => void
  user: { name: string; role: Role }
  noAuth?: boolean
  onSignOut?: () => void
  accountHref?: string
}

export function AppShell({ session, children }: { session: ShellSession; children: ReactNode }) {
  if (session.connections === undefined) {
    throw new Error('AppShell needs session.connections, which is missing')
  }
  const [localConnection, setLocalConnection] = useState(session.connections[0] ?? '')
  const [localApplication, setLocalApplication] = useState('')
  const application =
    session.onApplicationChange === undefined ? localApplication : (session.application ?? '')
  const applications = applicationChoices(application, session.applications)
  const [localRange, setLocalRange] = useState<TimeRange>('24h')
  const { onConnectionChange, onRangeChange, range } = session
  const rangeControlled = onRangeChange !== undefined && range !== undefined
  const requested: TimeRange | 'default' = rangeControlled
    ? session.rangeIsPanelDefault === true
      ? 'default'
      : range.kind === 'custom'
        ? 'custom'
        : range.preset
    : localRange
  const shown = requested
  const customRange: CustomRange | undefined =
    range?.kind === 'custom' ? { fromMs: range.fromMs, toMs: range.toMs } : undefined
  function changeRange(next: TimeRange) {
    if (!rangeControlled) {
      setLocalRange(next)
    } else if (next === 'custom') {
      const toMs = Date.now()
      onRangeChange({ kind: 'custom', fromMs: toMs - 86_400_000, toMs })
    } else {
      onRangeChange({ kind: 'preset', preset: next })
    }
  }
  const controlled = onConnectionChange !== undefined
  const screen = headerScopeFor(session.pathname)
  return (
    <div className="flex min-h-screen flex-col">
      {session.noAuth === true && <NoAuthBanner />}
      <Header
        connections={session.connections}
        connection={controlled ? (session.activeConnection ?? '') : localConnection}
        onConnectionChange={controlled ? onConnectionChange : setLocalConnection}
        canManageConnections={session.canManageConnections}
        connectionError={session.connectionError}
        applications={applications}
        application={application}
        onApplicationChange={session.onApplicationChange ?? setLocalApplication}
        applicationDisabled={
          session.applicationDisabled === true || screen.applicationReason !== null
        }
        applicationsNote={session.applicationsNote}
        disabledRanges={session.disabledRanges}
        rangeLimitNote={session.rangeLimitNote}
        rangeFixed={screen.range ?? undefined}
        range={shown}
        onRangeChange={changeRange}
        customRange={customRange}
        onCustomRangeChange={(next) => onRangeChange?.({ kind: 'custom', ...next })}
        refreshLabel={session.refreshLabel}
        user={session.user}
        onSignOut={session.onSignOut}
        accountHref={session.accountHref}
      />
      <TopTabs role={session.user.role} />
      <main className="min-w-0 flex-1">{children}</main>
    </div>
  )
}

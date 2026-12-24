export function applicationChoices(selected: string, names: readonly string[]): string[] {
  return selected !== '' && !names.includes(selected) ? [selected, ...names] : [...names]
}

export type HeaderScope = {
  applicationReason: string | null
  range: { label: string; reason: string } | null
}

const APPLICATION_REASON = 'The application filter applies to the Workflows screen'

const SCREENS_WITHOUT_RANGE: Record<string, { label: string; reason: string }> = {
  executors: { label: 'last 1h', reason: 'Executors always shows the last hour' },
  'audit-log': {
    label: 'not used',
    reason: 'The audit log has its own From and To fields',
  },
  queues: { label: 'not used', reason: 'Queues does not use a time range' },
  schedules: { label: 'not used', reason: 'Schedules does not use a time range' },
  users: { label: 'not used', reason: 'Users does not use a time range' },
  connections: { label: 'not used', reason: 'Connections does not use a time range' },
}

export function headerScopeFor(pathname: string): HeaderScope {
  const screen = pathname.split('/').find((part) => part !== '') ?? ''
  return {
    applicationReason: screen === 'workflows' ? null : APPLICATION_REASON,
    range: SCREENS_WITHOUT_RANGE[screen] ?? null,
  }
}

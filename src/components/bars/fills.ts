export type BarKind = 'completed' | 'failed' | 'running' | 'waiting' | 'cancelled'

export const BAR_META = {
  completed: { name: 'Completed', pattern: 'solid', textClass: 'text-ok' },
  failed: { name: 'Failed', pattern: 'diagonal hatch', textClass: 'text-danger' },
  running: { name: 'Running', pattern: 'vertical hatch', textClass: 'text-info' },
  waiting: { name: 'Waiting in queue', pattern: 'dashed', textClass: 'text-idle' },
  cancelled: { name: 'Cancelled', pattern: 'dotted', textClass: 'text-idle' },
} as const satisfies Record<BarKind, { name: string; pattern: string; textClass: string }>

export const BAR_KINDS = Object.keys(BAR_META) as BarKind[]

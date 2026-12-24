import type { BarKind } from '../components/bars/fills'

const statusBars: Record<string, BarKind> = {
  SUCCESS: 'completed',
  ERROR: 'failed',
  MAX_RECOVERY_ATTEMPTS_EXCEEDED: 'failed',
  PENDING: 'running',
  ENQUEUED: 'waiting',
  DELAYED: 'waiting',
  CANCELLED: 'cancelled',
  SUSPENDED: 'cancelled',
}

export function barForStatus(status: string): BarKind | null {
  return Object.hasOwn(statusBars, status) ? (statusBars[status] as BarKind) : null
}

export function barHeight(value: number, max: number, full: number): number {
  if (value < 0 || max < 0) {
    throw new RangeError('a bar value cannot be negative')
  }
  if (value === 0 || max === 0) {
    return 0
  }
  return Math.max(1, Math.round((value / max) * full))
}

export function barShare(value: number, max: number): number {
  if (value < 0 || max < 0) {
    throw new RangeError('a bar value cannot be negative')
  }
  if (value === 0 || max === 0) {
    return 0
  }
  return Math.max(2, Math.round((value / max) * 100))
}

export function bucketTime(ms: number, spanMs: number): string {
  const date = new Date(ms)
  const clock = date.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    ...(spanMs <= 3_600_000 * 2 ? { second: '2-digit' } : {}),
  })
  return spanMs > 86_400_000 * 2 ? `${date.toLocaleDateString('en-US')} ${clock}` : clock
}

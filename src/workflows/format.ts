import type { Total } from '../server/dbos/read'

const number = new Intl.NumberFormat('en-US')

export function formatDuration(ms: number): string {
  if (ms < 0) {
    throw new RangeError('a duration cannot be negative')
  }
  if (ms < 1_000) {
    return `${ms} ms`
  }
  if (ms < 60_000) {
    return `${(Math.floor(ms / 100) / 10).toFixed(1)} s`
  }
  const totalSeconds = Math.floor(ms / 1_000)
  if (totalSeconds < 3_600) {
    return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`
  }
  const totalMinutes = Math.floor(totalSeconds / 60)
  return `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m`
}

export function formatAge(ms: number): string {
  const seconds = Math.floor(Math.max(ms, 0) / 1_000)
  if (seconds < 1) {
    return 'just now'
  }
  if (seconds < 60) {
    return `${seconds} s ago`
  }
  if (seconds < 3_600) {
    return `${Math.floor(seconds / 60)} min ago`
  }
  if (seconds < 86_400) {
    return `${Math.floor(seconds / 3_600)} h ago`
  }
  return `${Math.floor(seconds / 86_400)} d ago`
}

export function formatCount(count: number): string {
  return number.format(count)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1_024) {
    return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
  }
  const kibibytes = Math.round(bytes / 1_024)
  if (kibibytes < 1_024) {
    return `${kibibytes} KiB`
  }
  return `${(bytes / 1_048_576).toFixed(1)} MiB`
}

export function formatTotal(total: Total): string {
  return `${number.format(total.count)}${total.capped ? '+' : ''}`
}

export function formatWorkflowDuration(
  workflow: {
    status: string
    createdAt: number
    startedAt: number | null
    completedAt: number | null
  },
  asOfMs: number,
): string {
  const began = workflow.startedAt ?? workflow.createdAt
  if (workflow.completedAt !== null) {
    return formatDuration(Math.max(workflow.completedAt - began, 0))
  }
  if (workflow.status === 'ENQUEUED' || workflow.status === 'DELAYED') {
    return 'not started'
  }
  if (workflow.status === 'PENDING' && workflow.startedAt !== null) {
    return `${formatDuration(Math.max(asOfMs - workflow.startedAt, 0))} so far`
  }
  return 'none yet'
}

export function formatOffset(ms: number): string {
  return ms < 0 ? `-${formatDuration(-ms)}` : formatDuration(ms)
}

export function formatTimestamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

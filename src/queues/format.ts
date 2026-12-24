import type { QueueRateLimit, QueueSummary } from '../server/dbos/queueSummary'

const whole = new Intl.NumberFormat('en-US')
const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 })

export function limitText(value: number | null): string {
  return value === null ? 'no limit' : whole.format(value)
}

export function rateLimitText(value: QueueRateLimit | null): string {
  return value === null
    ? 'no limit'
    : `${whole.format(value.limit)} per ${decimal.format(value.periodSec)} s`
}

export function pollingText(seconds: number | null): string {
  if (seconds === null) {
    return 'not stored'
  }
  const milliseconds = Math.round(seconds * 1000 * 1000) / 1000
  return seconds < 1 ? `${decimal.format(milliseconds)} ms` : `${decimal.format(seconds)} s`
}

export function partitioningLines(queue: QueueSummary): string[] {
  if (!queue.partitioned) {
    return ['Not partitioned']
  }
  const limits: string[] = []
  if (queue.partitionConcurrency !== null) {
    limits.push(`Concurrency per partition: ${limitText(queue.partitionConcurrency)}`)
  }
  if (queue.partitionWorkerConcurrency !== null) {
    limits.push(`Worker concurrency per partition: ${limitText(queue.partitionWorkerConcurrency)}`)
  }
  if (queue.partitionRateLimit !== null) {
    limits.push(`Rate limit per partition: ${rateLimitText(queue.partitionRateLimit)}`)
  }
  return ['Partitioned', ...(limits.length === 0 ? ['No partition limit stored'] : limits)]
}

export function depthText(count: number, lowerBound: boolean): string {
  return `${whole.format(count)}${lowerBound ? '+' : ''}`
}

export function waitingPhrase(count: number, capped: boolean): string {
  if (capped) {
    return `more than ${whole.format(count - 1)} waiting workflows`
  }
  return `${whole.format(count)} waiting ${count === 1 ? 'workflow' : 'workflows'}`
}

import { DatabaseFailure } from './errors'

export type QueueConfigRow = {
  name: string
  concurrency: number | null
  worker_concurrency: number | null
  rate_limit_max: number | null
  rate_limit_period_sec: number | null
  partition_queue: boolean
  partition_concurrency: number | null
  partition_worker_concurrency: number | null
  partition_rate_limit_max: number | null
  partition_rate_limit_period_sec: number | null
  polling_interval_sec: number
  application_name: string | null
}

export type QueueDepthRow = { queue_name: string; status: string; total: number }

export type QueueRateLimit = { limit: number; periodSec: number }

export type QueueSummary = {
  name: string
  registered: boolean
  unverified: boolean
  application: string | null
  concurrency: number | null
  workerConcurrency: number | null
  pollingIntervalSec: number | null
  rateLimit: QueueRateLimit | null
  partitioned: boolean
  partitionConcurrency: number | null
  partitionWorkerConcurrency: number | null
  partitionRateLimit: QueueRateLimit | null
  enqueued: number
  pending: number
}

export type QueueList = {
  queues: QueueSummary[]
  capped: boolean
  depthCapped: boolean
  schemaVersion: number
}

function rateLimitOf(
  label: string,
  limit: number | null,
  periodSec: number | null,
): QueueRateLimit | null {
  if (limit === null && periodSec === null) {
    return null
  }
  if (limit === null || periodSec === null) {
    throw new DatabaseFailure(`the ${label} is stored with only half of its pair`)
  }
  return { limit, periodSec }
}

function unregistered(name: string, unverified: boolean): QueueSummary {
  return {
    name,
    registered: false,
    unverified,
    application: null,
    concurrency: null,
    workerConcurrency: null,
    pollingIntervalSec: null,
    rateLimit: null,
    partitioned: false,
    partitionConcurrency: null,
    partitionWorkerConcurrency: null,
    partitionRateLimit: null,
    enqueued: 0,
    pending: 0,
  }
}

function registered(row: QueueConfigRow): QueueSummary {
  const partitionRateLimit = rateLimitOf(
    'partition rate limit',
    row.partition_rate_limit_max,
    row.partition_rate_limit_period_sec,
  )
  return {
    name: row.name,
    registered: true,
    unverified: false,
    application: row.application_name,
    concurrency: row.concurrency,
    workerConcurrency: row.worker_concurrency,
    pollingIntervalSec: row.polling_interval_sec,
    rateLimit: rateLimitOf('rate limit', row.rate_limit_max, row.rate_limit_period_sec),
    partitioned:
      row.partition_queue ||
      row.partition_concurrency !== null ||
      row.partition_worker_concurrency !== null ||
      partitionRateLimit !== null,
    partitionConcurrency: row.partition_concurrency,
    partitionWorkerConcurrency: row.partition_worker_concurrency,
    partitionRateLimit,
    enqueued: 0,
    pending: 0,
  }
}

export function summarizeQueues(
  configs: readonly QueueConfigRow[],
  depths: readonly QueueDepthRow[],
  depthScanCap: number,
  unverified: ReadonlySet<string> = new Set(),
): { queues: QueueSummary[]; depthCapped: boolean } {
  const byName = new Map<string, QueueSummary>()
  for (const row of configs) {
    byName.set(row.name, registered(row))
  }
  let scanned = 0
  for (const row of depths) {
    if (row.status !== 'ENQUEUED' && row.status !== 'PENDING') {
      throw new DatabaseFailure(`the queue depth read returned the status ${row.status}`)
    }
    scanned += row.total
    const queue =
      byName.get(row.queue_name) ?? unregistered(row.queue_name, unverified.has(row.queue_name))
    byName.set(row.queue_name, queue)
    if (row.status === 'ENQUEUED') {
      queue.enqueued += row.total
    } else {
      queue.pending += row.total
    }
  }
  return {
    queues: [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    depthCapped: scanned > depthScanCap,
  }
}

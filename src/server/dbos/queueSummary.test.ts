import { describe, expect, it } from 'vitest'
import { DatabaseFailure } from './errors'
import { type QueueConfigRow, type QueueDepthRow, summarizeQueues } from './queueSummary'

function config(name: string, changes: Partial<QueueConfigRow> = {}): QueueConfigRow {
  return {
    name,
    concurrency: null,
    worker_concurrency: null,
    rate_limit_max: null,
    rate_limit_period_sec: null,
    partition_queue: false,
    partition_concurrency: null,
    partition_worker_concurrency: null,
    partition_rate_limit_max: null,
    partition_rate_limit_period_sec: null,
    polling_interval_sec: 1,
    application_name: null,
    ...changes,
  }
}

const depth = (queue: string, status: string, total: number): QueueDepthRow => ({
  queue_name: queue,
  status,
  total,
})

describe('summarizing queues', () => {
  it('reports the stored configuration and the live depth of a registered queue', () => {
    const { queues, depthCapped } = summarizeQueues(
      [
        config('orders', {
          concurrency: 4,
          worker_concurrency: 2,
          rate_limit_max: 5,
          rate_limit_period_sec: 60,
          polling_interval_sec: 0.25,
          application_name: 'shop',
        }),
      ],
      [depth('orders', 'ENQUEUED', 7), depth('orders', 'PENDING', 2)],
      1000,
    )
    expect(depthCapped).toBe(false)
    expect(queues).toEqual([
      {
        name: 'orders',
        registered: true,
        unverified: false,
        application: 'shop',
        concurrency: 4,
        workerConcurrency: 2,
        pollingIntervalSec: 0.25,
        rateLimit: { limit: 5, periodSec: 60 },
        partitioned: false,
        partitionConcurrency: null,
        partitionWorkerConcurrency: null,
        partitionRateLimit: null,
        enqueued: 7,
        pending: 2,
      },
    ])
  })

  it('shows zero depth for a registered queue that has no active workflows', () => {
    const { queues } = summarizeQueues([config('idle')], [], 1000)
    expect(queues[0]).toMatchObject({ name: 'idle', enqueued: 0, pending: 0, registered: true })
  })

  it('lists a queue that has active workflows but no stored configuration, without inventing one', () => {
    const { queues } = summarizeQueues([config('known')], [depth('unserved', 'ENQUEUED', 3)], 1000)
    expect(queues.map((queue) => queue.name)).toEqual(['known', 'unserved'])
    expect(queues[1]).toEqual({
      name: 'unserved',
      registered: false,
      unverified: false,
      application: null,
      concurrency: null,
      workerConcurrency: null,
      pollingIntervalSec: null,
      rateLimit: null,
      partitioned: false,
      partitionConcurrency: null,
      partitionWorkerConcurrency: null,
      partitionRateLimit: null,
      enqueued: 3,
      pending: 0,
    })
  })

  it('marks a depth-only queue as unverified, not as unregistered, when its row was not looked up', () => {
    const { queues } = summarizeQueues([], [depth('far', 'ENQUEUED', 1)], 1000, new Set(['far']))
    expect(queues[0]).toMatchObject({ name: 'far', registered: false, unverified: true })
  })

  it('orders by name whatever order the rows came in', () => {
    const { queues } = summarizeQueues(
      [config('b'), config('a')],
      [depth('c', 'PENDING', 1), depth('a', 'ENQUEUED', 1)],
      1000,
    )
    expect(queues.map((queue) => queue.name)).toEqual(['a', 'b', 'c'])
  })

  it('treats a queue as partitioned when the column says so or any partition limit is stored', () => {
    const { queues } = summarizeQueues(
      [
        config('flag', { partition_queue: true }),
        config('limit', { partition_concurrency: 3 }),
        config('rate', { partition_rate_limit_max: 2, partition_rate_limit_period_sec: 1.5 }),
        config('plain'),
      ],
      [],
      1000,
    )
    expect(Object.fromEntries(queues.map((queue) => [queue.name, queue.partitioned]))).toEqual({
      flag: true,
      limit: true,
      rate: true,
      plain: false,
    })
    expect(queues.find((queue) => queue.name === 'rate')?.partitionRateLimit).toEqual({
      limit: 2,
      periodSec: 1.5,
    })
  })

  it('flags the depth as a lower bound when the scan reached its cap', () => {
    const rows = [depth('a', 'ENQUEUED', 6), depth('a', 'PENDING', 5)]
    expect(summarizeQueues([config('a')], rows, 10).depthCapped).toBe(true)
    expect(summarizeQueues([config('a')], rows, 11).depthCapped).toBe(false)
  })

  it('refuses a rate limit stored with only one of its two values', () => {
    expect(() =>
      summarizeQueues([config('half', { rate_limit_max: 5, rate_limit_period_sec: null })], [], 10),
    ).toThrow(DatabaseFailure)
    expect(() =>
      summarizeQueues(
        [config('half', { partition_rate_limit_max: null, partition_rate_limit_period_sec: 3 })],
        [],
        10,
      ),
    ).toThrow(/partition rate limit/)
  })

  it('refuses a status it did not ask for', () => {
    expect(() => summarizeQueues([], [depth('a', 'SUCCESS', 1)], 10)).toThrow(DatabaseFailure)
  })
})

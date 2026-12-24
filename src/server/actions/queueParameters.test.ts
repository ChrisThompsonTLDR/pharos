import { describe, expect, it } from 'vitest'
import {
  checkQueueName,
  checkQueueParameters,
  type QueueParameters,
  QueueParametersError,
  sameQueueSettings,
} from './queueParameters'

function problem(run: () => void): string {
  try {
    run()
  } catch (error) {
    if (error instanceof QueueParametersError) {
      return error.message
    }
    throw error
  }
  throw new Error('the input was accepted but should have been refused')
}

describe('a queue name', () => {
  it('accepts an ordinary name', () => {
    expect(() => checkQueueName('orders-eu')).not.toThrow()
  })

  it.each([
    ['', /1 to 256 characters/],
    ['   ', /1 to 256 characters/],
    ['x'.repeat(257), /1 to 256 characters/],
    ['bad\nname', /control characters/],
  ])('refuses %j', (name, message) => {
    expect(problem(() => checkQueueName(name))).toMatch(message)
  })

  it('refuses the prefix DBOS keeps for its own queues', () => {
    expect(problem(() => checkQueueName('_dbos_internal_queue'))).toMatch(/_dbos_/)
  })
})

describe('queue parameters', () => {
  it('accepts none, and accepts every parameter together when they agree', () => {
    expect(() => checkQueueParameters({})).not.toThrow()
    const all: QueueParameters = {
      concurrency: 10,
      workerConcurrency: 5,
      rateLimit: { limitPerPeriod: 100, periodSec: 60 },
      partitionConcurrency: 4,
      partitionWorkerConcurrency: 2,
      partitionRateLimit: { limitPerPeriod: 10, periodSec: 1.5 },
      minPollingIntervalMs: 250,
    }
    expect(() => checkQueueParameters(all)).not.toThrow()
  })

  it.each([
    ['concurrency', { concurrency: 0 }],
    ['concurrency', { concurrency: 1.5 }],
    ['concurrency', { concurrency: -3 }],
    ['concurrency', { concurrency: 2_147_483_648 }],
    ['worker concurrency', { workerConcurrency: 0 }],
    ['partition concurrency', { partitionConcurrency: 0 }],
    ['partition worker concurrency', { partitionWorkerConcurrency: 0 }],
  ] as const)(
    'refuses a %s that is not a whole number of at least 1 and at most 2147483647',
    (label, input) => {
      expect(problem(() => checkQueueParameters(input))).toMatch(
        new RegExp(`${label} must be a whole number of at least 1 and at most 2,147,483,647`, 'i'),
      )
    },
  )

  it.each([
    [{ rateLimit: { limitPerPeriod: 0, periodSec: 1 } }, /rate limit/i],
    [{ rateLimit: { limitPerPeriod: 5, periodSec: 0 } }, /rate limit/i],
    [{ rateLimit: { limitPerPeriod: 5, periodSec: Number.NaN } }, /rate limit/i],
    [{ partitionRateLimit: { limitPerPeriod: 5, periodSec: -1 } }, /partition rate limit/i],
  ] as const)('refuses an unusable rate limit', (input, message) => {
    expect(problem(() => checkQueueParameters(input))).toMatch(message)
  })

  it('refuses a polling interval that is not positive', () => {
    expect(problem(() => checkQueueParameters({ minPollingIntervalMs: 0 }))).toMatch(/polling/i)
    expect(problem(() => checkQueueParameters({ minPollingIntervalMs: Number.NaN }))).toMatch(
      /polling/i,
    )
  })

  it.each([
    [{ concurrency: 2, workerConcurrency: 3 }, /concurrency must be at least worker concurrency/i],
    [
      { concurrency: 2, partitionConcurrency: 3 },
      /concurrency must be at least partition concurrency/i,
    ],
    [
      { concurrency: 2, partitionWorkerConcurrency: 3 },
      /concurrency must be at least partition worker concurrency/i,
    ],
    [
      { workerConcurrency: 2, partitionWorkerConcurrency: 3 },
      /worker concurrency must be at least partition worker concurrency/i,
    ],
    [
      { partitionConcurrency: 2, partitionWorkerConcurrency: 3 },
      /partition concurrency must be at least partition worker concurrency/i,
    ],
  ] as const)('refuses limits that contradict each other: %j', (input, message) => {
    expect(problem(() => checkQueueParameters(input))).toMatch(message)
  })
})

describe('comparing a stored queue with the settings that were requested', () => {
  const requested: QueueParameters = {
    concurrency: 10,
    workerConcurrency: 5,
    rateLimit: { limitPerPeriod: 100, periodSec: 60 },
    partitionConcurrency: 4,
    partitionWorkerConcurrency: 2,
    partitionRateLimit: { limitPerPeriod: 10, periodSec: 1.5 },
    minPollingIntervalMs: 70,
  }
  const stored = { ...requested, minPollingIntervalMs: 70.00000000000001 }

  it('says the settings agree, whatever float noise the polling interval carries', () => {
    expect(sameQueueSettings(stored, requested)).toBe(true)
    expect(sameQueueSettings({ minPollingIntervalMs: 1000 }, {})).toBe(true)
    expect(sameQueueSettings({ concurrency: null, rateLimit: null }, {})).toBe(true)
  })

  it.each([
    ['concurrency', { concurrency: 11 }],
    ['worker concurrency', { workerConcurrency: 6 }],
    ['rate limit', { rateLimit: { limitPerPeriod: 100, periodSec: 61 } }],
    ['a missing rate limit', { rateLimit: undefined }],
    ['partition concurrency', { partitionConcurrency: 5 }],
    ['partition worker concurrency', { partitionWorkerConcurrency: 3 }],
    ['partition rate limit', { partitionRateLimit: { limitPerPeriod: 9, periodSec: 1.5 } }],
    ['polling interval', { minPollingIntervalMs: 71 }],
    ['the bound application', { applicationName: 'shop' }],
  ])('says they differ in %s', (_what, changes) => {
    expect(sameQueueSettings({ ...stored, ...changes }, requested)).toBe(false)
  })
})

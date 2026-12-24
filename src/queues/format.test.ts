import { describe, expect, it } from 'vitest'
import type { QueueSummary } from '../server/dbos/queueSummary'
import {
  depthText,
  limitText,
  partitioningLines,
  pollingText,
  rateLimitText,
  waitingPhrase,
} from './format'

const base: QueueSummary = {
  name: 'q',
  registered: true,
  unverified: false,
  application: null,
  concurrency: null,
  workerConcurrency: null,
  pollingIntervalSec: 1,
  rateLimit: null,
  partitioned: false,
  partitionConcurrency: null,
  partitionWorkerConcurrency: null,
  partitionRateLimit: null,
  enqueued: 0,
  pending: 0,
}

describe('a queue limit', () => {
  it('says no limit in words instead of leaving the cell empty', () => {
    expect(limitText(null)).toBe('no limit')
    expect(limitText(4)).toBe('4')
    expect(limitText(12_345)).toBe('12,345')
  })
})

describe('a rate limit', () => {
  it('says how many workflows start per how many seconds', () => {
    expect(rateLimitText({ limit: 5, periodSec: 60 })).toBe('5 per 60 s')
    expect(rateLimitText({ limit: 1, periodSec: 1.5 })).toBe('1 per 1.5 s')
    expect(rateLimitText(null)).toBe('no limit')
  })
})

describe('a polling interval', () => {
  it.each([
    [1, '1 s'],
    [0.25, '250 ms'],
    [0.07, '70 ms'],
    [2.5, '2.5 s'],
    [60, '60 s'],
  ])('shows %s seconds as %s', (seconds, text) => {
    expect(pollingText(seconds)).toBe(text)
  })

  it('says nothing is stored when there is no stored value', () => {
    expect(pollingText(null)).toBe('not stored')
  })
})

describe('the partitioning of a queue', () => {
  it('says a queue is not partitioned', () => {
    expect(partitioningLines(base)).toEqual(['Not partitioned'])
  })

  it('lists the stored partition limits under a word, not a color', () => {
    expect(
      partitioningLines({
        ...base,
        partitioned: true,
        partitionConcurrency: 3,
        partitionWorkerConcurrency: 2,
        partitionRateLimit: { limit: 10, periodSec: 1.5 },
      }),
    ).toEqual([
      'Partitioned',
      'Concurrency per partition: 3',
      'Worker concurrency per partition: 2',
      'Rate limit per partition: 10 per 1.5 s',
    ])
  })

  it('says a partitioned queue stores no partition limit when none is set', () => {
    expect(partitioningLines({ ...base, partitioned: true })).toEqual([
      'Partitioned',
      'No partition limit stored',
    ])
  })
})

describe('a queue depth', () => {
  it('shows the count, with a plus when it is a lower bound', () => {
    expect(depthText(0, false)).toBe('0')
    expect(depthText(1234, false)).toBe('1,234')
    expect(depthText(1234, true)).toBe('1,234+')
  })
})

describe('how a count of waiting workflows is worded', () => {
  it('formats the number and says one in the singular', () => {
    expect(waitingPhrase(1, false)).toBe('1 waiting workflow')
    expect(waitingPhrase(12_345, false)).toBe('12,345 waiting workflows')
  })

  it('says more than the cap, formatted, when the count was cut off', () => {
    expect(waitingPhrase(10_001, true)).toBe('more than 10,000 waiting workflows')
  })
})

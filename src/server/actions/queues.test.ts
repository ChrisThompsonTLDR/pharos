import { describe, expect, it } from 'vitest'
import { BadRequest } from './cancel'
import { parseDeleteQueueBody, parseRegisterQueueBody, storedQueueName } from './queues'

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof BadRequest) {
      return error.message
    }
    throw error
  }
  throw new Error('the request was accepted but should have been refused')
}

describe('the body of a Register queue request', () => {
  it('takes a bare name and records it, with no parameters', () => {
    const parsed = parseRegisterQueueBody({ name: 'orders', expectedCount: 1 })
    expect(parsed.command).toEqual({ name: 'orders', parameters: {} })
    expect(parsed.targetIds).toEqual(['orders'])
    expect(parsed.expectedCount).toBe(1)
    expect(parsed.parameters).toEqual({ name: 'orders', expectedCount: 1 })
  })

  it('takes every parameter and records each as a flat audit value', () => {
    const parsed = parseRegisterQueueBody({
      name: 'orders',
      concurrency: 10,
      workerConcurrency: 5,
      rateLimit: { limitPerPeriod: 100, periodSec: 60 },
      partitionConcurrency: 4,
      partitionWorkerConcurrency: 2,
      partitionRateLimit: { limitPerPeriod: 10, periodSec: 1.5 },
      minPollingIntervalMs: 250,
      expectedCount: 1,
    })
    expect(parsed.command.parameters).toEqual({
      concurrency: 10,
      workerConcurrency: 5,
      rateLimit: { limitPerPeriod: 100, periodSec: 60 },
      partitionConcurrency: 4,
      partitionWorkerConcurrency: 2,
      partitionRateLimit: { limitPerPeriod: 10, periodSec: 1.5 },
      minPollingIntervalMs: 250,
    })
    expect(parsed.parameters).toEqual({
      name: 'orders',
      concurrency: 10,
      workerConcurrency: 5,
      rateLimit: 100,
      rateLimitPeriodSec: 60,
      partitionConcurrency: 4,
      partitionWorkerConcurrency: 2,
      partitionRateLimit: 10,
      partitionRateLimitPeriodSec: 1.5,
      minPollingIntervalMs: 250,
      expectedCount: 1,
    })
  })

  it('refuses a body that is not an object, a name that is missing and a reserved name', () => {
    expect(refusal(() => parseRegisterQueueBody('orders'))).toMatch(/JSON object/)
    expect(refusal(() => parseRegisterQueueBody({ expectedCount: 1 }))).toMatch(/name must be/)
    expect(refusal(() => parseRegisterQueueBody({ name: '_dbos_x', expectedCount: 1 }))).toMatch(
      /_dbos_/,
    )
  })

  it('refuses a parameter that is not a number, with the field named', () => {
    expect(
      refusal(() => parseRegisterQueueBody({ name: 'q', concurrency: '4', expectedCount: 1 })),
    ).toMatch(/concurrency must be a number/)
    expect(
      refusal(() =>
        parseRegisterQueueBody({ name: 'q', rateLimit: { limitPerPeriod: 1 }, expectedCount: 1 }),
      ),
    ).toMatch(/rateLimit must have limitPerPeriod and periodSec as numbers/)
    expect(
      refusal(() => parseRegisterQueueBody({ name: 'q', rateLimit: 5, expectedCount: 1 })),
    ).toMatch(/rateLimit must have limitPerPeriod and periodSec as numbers/)
  })

  it('refuses parameters that contradict each other with the reason', () => {
    expect(
      refusal(() =>
        parseRegisterQueueBody({
          name: 'q',
          concurrency: 2,
          workerConcurrency: 3,
          expectedCount: 1,
        }),
      ),
    ).toMatch(/Concurrency must be at least worker concurrency/)
  })

  it('refuses a missing confirmation count', () => {
    expect(refusal(() => parseRegisterQueueBody({ name: 'q' }))).toMatch(/expectedCount/)
  })
})

describe('the body of a Delete queue request', () => {
  it('takes the name and the number of waiting workflows the person confirmed, which may be zero', () => {
    expect(parseDeleteQueueBody({ name: 'orders', expectedCount: 0, connectionId: '3' })).toEqual({
      name: 'orders',
      expectedCount: 0,
      connectionId: '3',
    })
    expect(
      parseDeleteQueueBody({ name: 'orders', expectedCount: 12, connectionId: '3' }).expectedCount,
    ).toBe(12)
  })

  it.each([
    [{ expectedCount: 1 }, /name must be/],
    [{ name: 'q' }, /expectedCount/],
    [{ name: 'q', expectedCount: -1 }, /expectedCount/],
    [{ name: 'q', expectedCount: 1.5 }, /expectedCount/],
    [{ name: 'q', expectedCount: '1' }, /expectedCount/],
    [{ name: 'q', expectedCount: 1 }, /connectionId must be/],
    [{ name: 'q', expectedCount: 1, connectionId: 3 }, /connectionId must be/],
    ['q', /JSON object/],
  ])('refuses %j', (body, message) => {
    expect(refusal(() => parseDeleteQueueBody(body))).toMatch(message)
  })
})

describe('the name of a queue to delete', () => {
  it('accepts any stored name up to 1,024 characters, including ones Register would refuse', () => {
    expect(storedQueueName('x'.repeat(1024))).toHaveLength(1024)
    expect(storedQueueName('   ')).toBe('   ')
    expect(
      parseDeleteQueueBody({ name: 'y'.repeat(300), expectedCount: 0, connectionId: '1' }).name,
    ).toHaveLength(300)
  })

  it.each(['', 'x'.repeat(1025), 'a\u0007b', null, 7])('refuses %j', (value) => {
    expect(refusal(() => storedQueueName(value))).toMatch(/name must be 1 to 1024 characters/)
  })
})

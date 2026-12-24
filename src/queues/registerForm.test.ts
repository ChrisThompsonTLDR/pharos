import { describe, expect, it } from 'vitest'
import { emptyRegisterForm, parseRegisterForm, type RegisterFormValues } from './registerForm'

const form = (changes: Partial<RegisterFormValues>): RegisterFormValues => ({
  ...emptyRegisterForm,
  ...changes,
})

describe('the Register queue form', () => {
  it('needs only a name, and sends no parameter for an empty field', () => {
    expect(parseRegisterForm(form({ name: ' orders ' }))).toEqual({
      problem: null,
      name: 'orders',
      parameters: {},
    })
  })

  it('has no problem to show while the name is still empty, so the button stays off without a message', () => {
    expect(parseRegisterForm(form({}))).toEqual({ problem: null, name: '', parameters: {} })
  })

  it('accepts a decimal and surrounding spaces, and shows a negative number as out of range', () => {
    expect(parseRegisterForm(form({ name: 'q', pollingMs: ' 0.5 ' })).parameters).toEqual({
      minPollingIntervalMs: 0.5,
    })
    expect(parseRegisterForm(form({ name: 'q', concurrency: '-3' })).problem).toMatch(
      /Concurrency must be a whole number of at least 1/,
    )
  })

  it('reads every field as a number and the polling interval as milliseconds', () => {
    const parsed = parseRegisterForm(
      form({
        name: 'orders',
        concurrency: '10',
        workerConcurrency: '5',
        rateLimitCount: '100',
        rateLimitPeriod: '60',
        partitionConcurrency: '4',
        partitionWorkerConcurrency: '2',
        partitionRateLimitCount: '10',
        partitionRateLimitPeriod: '1.5',
        pollingMs: '250',
      }),
    )
    expect(parsed).toEqual({
      problem: null,
      name: 'orders',
      parameters: {
        concurrency: 10,
        workerConcurrency: 5,
        rateLimit: { limitPerPeriod: 100, periodSec: 60 },
        partitionConcurrency: 4,
        partitionWorkerConcurrency: 2,
        partitionRateLimit: { limitPerPeriod: 10, periodSec: 1.5 },
        minPollingIntervalMs: 250,
      },
    })
  })

  it.each([
    [{ concurrency: 'many' }, /Concurrency must be a number/],
    [{ workerConcurrency: '1e400' }, /Worker concurrency must be a number/],
    [{ pollingMs: 'fast' }, /Polling interval must be a number of milliseconds/],
    [{ rateLimitCount: '5' }, /Give the rate limit both its number of workflows and its period/],
    [{ rateLimitPeriod: '5' }, /Give the rate limit both its number of workflows and its period/],
    [
      { partitionRateLimitCount: '5' },
      /Give the partition rate limit both its number of workflows and its period/,
    ],
    [
      { concurrency: '0' },
      /Concurrency must be a whole number of at least 1 and at most 2,147,483,647/,
    ],
    [
      { concurrency: '2', workerConcurrency: '3' },
      /Concurrency must be at least worker concurrency/,
    ],
    [{ name: '_dbos_x' }, /_dbos_/],
    [{ concurrency: '0x10' }, /Concurrency must be a number written with digits/],
    [{ concurrency: '1e3' }, /Concurrency must be a number written with digits/],
    [{ workerConcurrency: '1_000' }, /Worker concurrency must be a number written with digits/],
    [
      { pollingMs: ' 2 5' },
      /Polling interval must be a number of milliseconds written with digits/,
    ],
    [
      { rateLimitPeriod: 'Infinity', rateLimitCount: '5' },
      /period of the rate limit must be a number of seconds written with digits/,
    ],
    [{ concurrency: '+5' }, /Concurrency must be a number written with digits/],
  ])('shows why %j cannot be registered', (changes, message) => {
    const parsed = parseRegisterForm(form({ name: 'q', ...changes }))
    expect(parsed.problem).toMatch(message)
  })
})

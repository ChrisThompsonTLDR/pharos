import { hasControlCharacter } from '../controlCharacters'

export const maxQueueNameLength = 256
export const reservedQueuePrefix = '_dbos_'
export const maxStoredQueueNameLength = 1024
const maxInt4 = 2_147_483_647

export type QueueRateLimitInput = { limitPerPeriod: number; periodSec: number }

export type QueueParameters = {
  concurrency?: number
  workerConcurrency?: number
  rateLimit?: QueueRateLimitInput
  partitionConcurrency?: number
  partitionWorkerConcurrency?: number
  partitionRateLimit?: QueueRateLimitInput
  minPollingIntervalMs?: number
}

export class QueueParametersError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QueueParametersError'
  }
}

export function checkQueueName(name: string): void {
  if (name.trim() === '' || name.length > maxQueueNameLength || hasControlCharacter(name)) {
    throw new QueueParametersError(
      `The queue name must be 1 to ${maxQueueNameLength} characters, not only spaces, without control characters.`,
    )
  }
  if (name.startsWith(reservedQueuePrefix)) {
    throw new QueueParametersError(
      `Names that start with ${reservedQueuePrefix} belong to the internal queues of DBOS, so choose another name.`,
    )
  }
}

function wholeLimit(label: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > maxInt4)) {
    throw new QueueParametersError(
      `${label} must be a whole number of at least 1 and at most 2,147,483,647.`,
    )
  }
}

function rateLimit(label: string, value: QueueRateLimitInput | undefined): void {
  if (value === undefined) {
    return
  }
  const { limitPerPeriod, periodSec } = value
  if (
    !Number.isInteger(limitPerPeriod) ||
    limitPerPeriod < 1 ||
    limitPerPeriod > maxInt4 ||
    !Number.isFinite(periodSec) ||
    periodSec <= 0
  ) {
    throw new QueueParametersError(
      `${label} needs a whole number of workflows, at least 1 and at most 2,147,483,647, and a period in seconds above 0.`,
    )
  }
}

function atLeast(larger: number | undefined, smaller: number | undefined, words: string): void {
  if (larger !== undefined && smaller !== undefined && smaller > larger) {
    throw new QueueParametersError(words)
  }
}

export function checkQueueParameters(parameters: QueueParameters): void {
  const {
    concurrency,
    workerConcurrency,
    partitionConcurrency,
    partitionWorkerConcurrency,
    minPollingIntervalMs,
  } = parameters
  wholeLimit('Concurrency', concurrency)
  wholeLimit('Worker concurrency', workerConcurrency)
  wholeLimit('Partition concurrency', partitionConcurrency)
  wholeLimit('Partition worker concurrency', partitionWorkerConcurrency)
  rateLimit('The rate limit', parameters.rateLimit)
  rateLimit('The partition rate limit', parameters.partitionRateLimit)
  if (
    minPollingIntervalMs !== undefined &&
    (!Number.isFinite(minPollingIntervalMs) || minPollingIntervalMs <= 0)
  ) {
    throw new QueueParametersError('The polling interval must be a number of milliseconds above 0.')
  }
  atLeast(
    concurrency,
    workerConcurrency,
    'Concurrency must be at least worker concurrency, because the workers together cannot run more than the queue allows.',
  )
  atLeast(
    concurrency,
    partitionConcurrency,
    'Concurrency must be at least partition concurrency, because one partition cannot run more than the whole queue allows.',
  )
  atLeast(
    concurrency,
    partitionWorkerConcurrency,
    'Concurrency must be at least partition worker concurrency, because one partition cannot run more than the whole queue allows.',
  )
  atLeast(
    workerConcurrency,
    partitionWorkerConcurrency,
    'Worker concurrency must be at least partition worker concurrency, because one partition cannot run more on a worker than the worker allows.',
  )
  atLeast(
    partitionConcurrency,
    partitionWorkerConcurrency,
    'Partition concurrency must be at least partition worker concurrency, because one worker cannot run more of a partition than the partition allows.',
  )
}

export type StoredQueueSettings = {
  concurrency?: number | null
  workerConcurrency?: number | null
  rateLimit?: QueueRateLimitInput | null
  partitionConcurrency?: number | null
  partitionWorkerConcurrency?: number | null
  partitionRateLimit?: QueueRateLimitInput | null
  minPollingIntervalMs?: number | null
  applicationName?: string | null
}

const defaultPollingMs = 1000

function sameNumber(a: number | null | undefined, b: number | null | undefined): boolean {
  return (a ?? null) === (b ?? null)
}

function sameRate(
  a: QueueRateLimitInput | null | undefined,
  b: QueueRateLimitInput | null | undefined,
): boolean {
  if (a == null || b == null) {
    return a == null && b == null
  }
  return a.limitPerPeriod === b.limitPerPeriod && a.periodSec === b.periodSec
}

export function sameQueueSettings(
  stored: StoredQueueSettings,
  requested: QueueParameters,
): boolean {
  return (
    sameNumber(stored.concurrency, requested.concurrency) &&
    sameNumber(stored.workerConcurrency, requested.workerConcurrency) &&
    sameRate(stored.rateLimit, requested.rateLimit) &&
    sameNumber(stored.partitionConcurrency, requested.partitionConcurrency) &&
    sameNumber(stored.partitionWorkerConcurrency, requested.partitionWorkerConcurrency) &&
    sameRate(stored.partitionRateLimit, requested.partitionRateLimit) &&
    Math.abs(
      (stored.minPollingIntervalMs ?? defaultPollingMs) -
        (requested.minPollingIntervalMs ?? defaultPollingMs),
    ) < 1e-6 &&
    (stored.applicationName ?? null) === null
  )
}

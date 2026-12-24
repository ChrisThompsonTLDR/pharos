import {
  checkQueueName,
  checkQueueParameters,
  type QueueParameters,
  QueueParametersError,
} from '../server/actions/queueParameters'

export type RegisterFormValues = {
  name: string
  concurrency: string
  workerConcurrency: string
  rateLimitCount: string
  rateLimitPeriod: string
  partitionConcurrency: string
  partitionWorkerConcurrency: string
  partitionRateLimitCount: string
  partitionRateLimitPeriod: string
  pollingMs: string
}

export const emptyRegisterForm: RegisterFormValues = {
  name: '',
  concurrency: '',
  workerConcurrency: '',
  rateLimitCount: '',
  rateLimitPeriod: '',
  partitionConcurrency: '',
  partitionWorkerConcurrency: '',
  partitionRateLimitCount: '',
  partitionRateLimitPeriod: '',
  pollingMs: '',
}

export type ParsedRegisterForm = {
  problem: string | null
  name: string
  parameters: QueueParameters
}

const plainNumber = /^-?\d+(\.\d+)?$/

function numberOf(text: string, problem: string): number | undefined {
  const trimmed = text.trim()
  if (trimmed === '') {
    return undefined
  }
  if (!plainNumber.test(trimmed)) {
    throw new QueueParametersError(problem)
  }
  const value = Number(trimmed)
  if (!Number.isFinite(value)) {
    throw new QueueParametersError(problem)
  }
  return value
}

function rateLimitOf(
  label: string,
  count: string,
  period: string,
): { limitPerPeriod: number; periodSec: number } | undefined {
  const limitPerPeriod = numberOf(
    count,
    `The number of workflows of the ${label} must be a number written with digits.`,
  )
  const periodSec = numberOf(
    period,
    `The period of the ${label} must be a number of seconds written with digits.`,
  )
  if (limitPerPeriod === undefined && periodSec === undefined) {
    return undefined
  }
  if (limitPerPeriod === undefined || periodSec === undefined) {
    throw new QueueParametersError(
      `Give the ${label} both its number of workflows and its period in seconds, or neither.`,
    )
  }
  return { limitPerPeriod, periodSec }
}

export function parseRegisterForm(values: RegisterFormValues): ParsedRegisterForm {
  const name = values.name.trim()
  const parameters: QueueParameters = {}
  try {
    const concurrency = numberOf(
      values.concurrency,
      'Concurrency must be a number written with digits, such as 10.',
    )
    const workerConcurrency = numberOf(
      values.workerConcurrency,
      'Worker concurrency must be a number written with digits, such as 5.',
    )
    const partitionConcurrency = numberOf(
      values.partitionConcurrency,
      'Partition concurrency must be a number written with digits, such as 4.',
    )
    const partitionWorkerConcurrency = numberOf(
      values.partitionWorkerConcurrency,
      'Partition worker concurrency must be a number written with digits, such as 2.',
    )
    const minPollingIntervalMs = numberOf(
      values.pollingMs,
      'Polling interval must be a number of milliseconds written with digits, such as 250.',
    )
    const rateLimit = rateLimitOf('rate limit', values.rateLimitCount, values.rateLimitPeriod)
    const partitionRateLimit = rateLimitOf(
      'partition rate limit',
      values.partitionRateLimitCount,
      values.partitionRateLimitPeriod,
    )
    if (concurrency !== undefined) parameters.concurrency = concurrency
    if (workerConcurrency !== undefined) parameters.workerConcurrency = workerConcurrency
    if (rateLimit !== undefined) parameters.rateLimit = rateLimit
    if (partitionConcurrency !== undefined) parameters.partitionConcurrency = partitionConcurrency
    if (partitionWorkerConcurrency !== undefined) {
      parameters.partitionWorkerConcurrency = partitionWorkerConcurrency
    }
    if (partitionRateLimit !== undefined) parameters.partitionRateLimit = partitionRateLimit
    if (minPollingIntervalMs !== undefined) parameters.minPollingIntervalMs = minPollingIntervalMs
    if (name !== '') {
      checkQueueName(name)
    }
    checkQueueParameters(parameters)
  } catch (error) {
    if (error instanceof QueueParametersError) {
      return { problem: error.message, name, parameters }
    }
    throw error
  }
  return { problem: null, name, parameters }
}

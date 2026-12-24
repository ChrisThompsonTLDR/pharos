import { DBOSClient as DBOSClient59 } from '@dbos-inc/dbos-sdk'
import {
  TimeMatcher,
  validateCrontab,
  validateTimezone,
} from '@dbos-inc/dbos-sdk/internal/scheduler/crontab'
import { DBOSClient as DBOSClient56 } from 'dbos-sdk-v5-6'
import { DBOSClient as DBOSClient57 } from 'dbos-sdk-v5-7'
import { describeFailure } from '../dbos/errors'
import { actionsUnsupportedMessage } from './availability'
import { type ClientSdk, clientSdkFor } from './clientVersions'
import { ClientDeadlineError, QueueRefusal, SchemaVersionRefusal } from './errors'
import { type QueueParameters, sameQueueSettings } from './queueParameters'

const clientPoolSize = 2
export const applicationName = 'dbos-ui'

export type ClientLimits = { deadlineMs: number; statementTimeoutMs: number }
/** schemaVersion is the version read from the database for this action; it decides the SDK client. */
export type ClientSettings = ClientLimits & { schemaVersion: number }

type DBOSClient = Pick<
  DBOSClient59,
  | 'backfillSchedule'
  | 'cancelWorkflow'
  | 'createSchedule'
  | 'deleteQueue'
  | 'deleteSchedule'
  | 'deleteWorkflow'
  | 'destroy'
  | 'enqueuePortable'
  | 'forkWorkflow'
  | 'pauseSchedule'
  | 'registerQueue'
  | 'resumeSchedule'
  | 'resumeWorkflow'
  | 'retrieveQueue'
  | 'rewindWorkflow'
  | 'send'
  | 'triggerSchedule'
  | 'updateSchedule'
>

type ClientOptions = { systemDatabaseUrl: string; systemDatabasePoolSize: number }

// 5.9.0 names its prepared statements unless told not to, and a transaction-mode pooler can lose them.
const clientsBySdk: Record<ClientSdk, (options: ClientOptions) => Promise<DBOSClient>> = {
  '5.6.0': (options) => DBOSClient56.create(options),
  '5.7.0': (options) => DBOSClient57.create(options),
  '5.9.0': (options) =>
    DBOSClient59.create({ ...options, systemDatabasePreparedStatements: false }),
}

export type CancelRequest = { workflowId: string; cancelChildren: boolean }
export type DeleteRequest = { workflowId: string; deleteChildren: boolean }
export type ResumeRequest = { workflowId: string }
export type ForkRequest = {
  workflowId: string
  startStep: number
  newWorkflowId: string
  applicationVersion?: string
  queueName?: string
}
export type RewindRequest = { workflowId: string; startStep: number }
export type EnqueueRequest = {
  workflowId: string
  workflowName: string
  queueName: string
  applicationVersion?: string
  positional: unknown[]
  named?: Record<string, unknown>
}
export type RegisterQueueRequest = { name: string; parameters: QueueParameters }
export type DeleteQueueRequest = { name: string }
export type SendRequest = {
  destinationId: string
  topic?: string
  message: unknown
  idempotencyKey: string
}

export type ScheduleNameRequest = { name: string }
export type BackfillRequest = { name: string; start: Date; end: Date }
export type ScheduleUpdateRequest = {
  name: string
  schedule?: string
  context?: { value: unknown }
  automaticBackfill?: boolean
  cronTimezone?: string | null
  queueName?: string | null
}
export type ScheduleCreateRequest = {
  name: string
  workflowName: string
  application: string
  schedule: string
  context: unknown
  automaticBackfill: boolean
  cronTimezone?: string
  queueName?: string
}

function connectionUrl(writeUrl: string, settings: ClientLimits): string {
  const url = new URL(writeUrl)
  url.searchParams.set('application_name', applicationName)
  url.searchParams.set('statement_timeout', String(settings.statementTimeoutMs))
  url.searchParams.set('lock_timeout', String(settings.statementTimeoutMs))
  return url.toString()
}

export type ClientControl = { aborted: boolean; calling: string | null }

type ClientFactory = () => Promise<DBOSClient>

function clientFactory(writeUrl: string, settings: ClientSettings): ClientFactory {
  return async () => {
    const sdk = clientSdkFor(settings.schemaVersion)
    if (sdk === null) {
      throw new SchemaVersionRefusal(actionsUnsupportedMessage(settings.schemaVersion))
    }
    return clientsBySdk[sdk]({
      systemDatabaseUrl: connectionUrl(writeUrl, settings),
      systemDatabasePoolSize: clientPoolSize,
    })
  }
}

async function withClientFrom<T>(
  create: ClientFactory,
  settings: ClientLimits,
  work: (client: DBOSClient, control: ClientControl) => Promise<T>,
): Promise<T> {
  if (!Number.isInteger(settings.deadlineMs) || settings.deadlineMs <= 0) {
    throw new Error('the action deadline must be a positive whole number of milliseconds')
  }
  const control: ClientControl = { aborted: false, calling: null }
  let client: DBOSClient | undefined
  const release = async () => {
    await client?.destroy().catch((error: unknown) => {
      console.error('the DBOS client could not be closed', describeFailure(error))
    })
  }
  const run = (async () => {
    client = await create()
    try {
      if (control.aborted) {
        throw new ClientDeadlineError(settings.deadlineMs, control.calling)
      }
      return await work(client, control)
    } finally {
      await release()
    }
  })()
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      control.aborted = true
      reject(new ClientDeadlineError(settings.deadlineMs, control.calling))
    }, settings.deadlineMs)
  })
  try {
    return await Promise.race([run, deadline])
  } catch (error) {
    if (error instanceof ClientDeadlineError) {
      run.catch((late: unknown) => {
        console.error('the DBOS client ended after its deadline', describeFailure(late))
      })
      await release()
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export const singleCall = 'the action'

export function singleCallThroughClient<T>(
  create: ClientFactory,
  settings: ClientLimits,
  work: (client: DBOSClient) => Promise<T>,
): Promise<T> {
  return withClientFrom(create, settings, (client, control) => {
    control.calling = singleCall
    return work(client)
  })
}

function withClient<T>(
  writeUrl: string,
  settings: ClientSettings,
  work: (client: DBOSClient) => Promise<T>,
): Promise<T> {
  return singleCallThroughClient(clientFactory(writeUrl, settings), settings, work)
}

export function cancelThroughClient(
  writeUrl: string,
  request: CancelRequest,
  settings: ClientSettings,
): Promise<void> {
  return withClient(writeUrl, settings, (client) =>
    client.cancelWorkflow(request.workflowId, { cancelChildren: request.cancelChildren }),
  )
}

export function deleteThroughClient(
  writeUrl: string,
  request: DeleteRequest,
  settings: ClientSettings,
): Promise<void> {
  return withClient(writeUrl, settings, (client) =>
    client.deleteWorkflow(request.workflowId, request.deleteChildren),
  )
}

export async function resumeThroughClient(
  writeUrl: string,
  request: ResumeRequest,
  settings: ClientSettings,
): Promise<void> {
  await withClient(writeUrl, settings, (client) => client.resumeWorkflow(request.workflowId))
}

export async function rewindThroughClient(
  writeUrl: string,
  request: RewindRequest,
  settings: ClientSettings,
): Promise<void> {
  await withClient(writeUrl, settings, (client) =>
    client.rewindWorkflow(request.workflowId, { startStep: request.startStep }),
  )
}

export function forkThroughClient(
  writeUrl: string,
  request: ForkRequest,
  settings: ClientSettings,
): Promise<string> {
  return withClient(writeUrl, settings, (client) =>
    client.forkWorkflow(request.workflowId, request.startStep, {
      newWorkflowID: request.newWorkflowId,
      ...(request.applicationVersion === undefined
        ? {}
        : { applicationVersion: request.applicationVersion }),
      ...(request.queueName === undefined ? {} : { queueName: request.queueName }),
    }),
  )
}

export function enqueueThroughClient(
  writeUrl: string,
  request: EnqueueRequest,
  settings: ClientSettings,
): Promise<string> {
  return withClient(writeUrl, settings, async (client) => {
    const handle = await client.enqueuePortable(
      {
        workflowName: request.workflowName,
        queueName: request.queueName,
        workflowID: request.workflowId,
        ...(request.applicationVersion === undefined
          ? {}
          : { appVersion: request.applicationVersion }),
      },
      request.positional,
      request.named,
    )
    return handle.workflowID
  })
}

export function sendThroughClient(
  writeUrl: string,
  request: SendRequest,
  settings: ClientSettings,
): Promise<void> {
  return withClient(writeUrl, settings, (client) =>
    client.send(request.destinationId, request.message, request.topic, request.idempotencyKey, {
      serializationType: 'portable',
    }),
  )
}

export async function pauseScheduleThroughClient(
  writeUrl: string,
  request: ScheduleNameRequest,
  settings: ClientSettings,
): Promise<void> {
  await withClient(writeUrl, settings, (client) => client.pauseSchedule(request.name))
}

export async function resumeScheduleThroughClient(
  writeUrl: string,
  request: ScheduleNameRequest,
  settings: ClientSettings,
): Promise<void> {
  await withClient(writeUrl, settings, (client) => client.resumeSchedule(request.name))
}

export async function deleteScheduleThroughClient(
  writeUrl: string,
  request: ScheduleNameRequest,
  settings: ClientSettings,
): Promise<void> {
  await withClient(writeUrl, settings, (client) => client.deleteSchedule(request.name))
}

export function triggerScheduleThroughClient(
  writeUrl: string,
  request: ScheduleNameRequest,
  settings: ClientSettings,
): Promise<string> {
  return withClient(writeUrl, settings, async (client) => {
    const handle = await client.triggerSchedule(request.name)
    return handle.workflowID
  })
}

export function backfillScheduleThroughClient(
  writeUrl: string,
  request: BackfillRequest,
  settings: ClientSettings,
): Promise<string[]> {
  return withClient(writeUrl, settings, async (client) => {
    const handles = await client.backfillSchedule(request.name, request.start, request.end)
    return handles.map((handle) => handle.workflowID)
  })
}

export async function updateScheduleThroughClient(
  writeUrl: string,
  request: ScheduleUpdateRequest,
  settings: ClientSettings,
): Promise<void> {
  await withClient(writeUrl, settings, (client) =>
    client.updateSchedule(request.name, {
      ...(request.schedule === undefined ? {} : { schedule: request.schedule }),
      ...(request.context === undefined ? {} : { context: request.context.value }),
      ...(request.automaticBackfill === undefined
        ? {}
        : { automaticBackfill: request.automaticBackfill }),
      ...(request.cronTimezone === undefined ? {} : { cronTimezone: request.cronTimezone }),
      ...(request.queueName === undefined ? {} : { queueName: request.queueName }),
    }),
  )
}

export async function createScheduleThroughClient(
  writeUrl: string,
  request: ScheduleCreateRequest,
  settings: ClientSettings,
): Promise<void> {
  await withClient(writeUrl, settings, (client) =>
    client.createSchedule({
      scheduleName: request.name,
      workflowName: request.workflowName,
      schedule: request.schedule,
      context: request.context,
      applicationName: request.application,
      options: {
        automaticBackfill: request.automaticBackfill,
        ...(request.cronTimezone === undefined ? {} : { cronTimezone: request.cronTimezone }),
        ...(request.queueName === undefined ? {} : { queueName: request.queueName }),
      },
    }),
  )
}

export function cronProblem(cron: string | null, timezone: string | null): string | null {
  try {
    if (cron !== null) {
      validateCrontab(cron)
    }
    if (timezone !== null) {
      validateTimezone(timezone)
    }
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export class ScheduleTickError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ScheduleTickError'
  }
}

export type TickCount = { count: number; capped: boolean }

export function countScheduleTicks(
  request: { cron: string; timezone: string | null; start: Date; end: Date },
  cap: number,
): TickCount {
  let matcher: TimeMatcher
  try {
    matcher = new TimeMatcher(request.cron, request.timezone ?? undefined)
  } catch (error) {
    throw new ScheduleTickError(
      `The cron expression ${request.cron} could not be counted: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const nextAfter = (after: number): number => {
    const next = matcher.nextWakeupTime(after).getTime()
    if (!matcher.match(next)) {
      throw new ScheduleTickError(
        `The schedule never fires after ${new Date(after).toISOString()}, so DBOS cannot backfill it.`,
      )
    }
    return next
  }
  let count = 0
  let next = nextAfter(request.start.getTime())
  while (next < request.end.getTime()) {
    count += 1
    if (count > cap) {
      return { count: cap, capped: true }
    }
    next = nextAfter(next)
  }
  return { count, capped: false }
}

export type QueueRegistrar = Pick<DBOSClient, 'retrieveQueue' | 'registerQueue'>

export async function registerOnClient(
  client: QueueRegistrar,
  request: RegisterQueueRequest,
): Promise<{ existed: boolean }> {
  const { concurrency, ...rest } = request.parameters
  const existing = await client.retrieveQueue(request.name)
  if (existing !== null) {
    if (sameQueueSettings(existing, request.parameters)) {
      return { existed: true }
    }
    throw new QueueRefusal(
      `A queue named ${request.name} is already registered with different settings, and registering it again would overwrite them. Nothing was changed.`,
    )
  }
  const stored = await client.registerQueue(request.name, {
    ...rest,
    ...(concurrency === undefined ? {} : { globalConcurrency: concurrency }),
    onConflict: 'never_update',
  })
  if (!sameQueueSettings(stored, request.parameters)) {
    throw new QueueRefusal(
      `Another registration of ${request.name} landed first, so its settings were kept and the ones entered here were not stored.`,
    )
  }
  return { existed: false }
}

export function registerQueueThroughClient(
  writeUrl: string,
  request: RegisterQueueRequest,
  settings: ClientSettings,
): Promise<{ existed: boolean }> {
  return withClient(writeUrl, settings, (client) => registerOnClient(client, request))
}

export function deleteQueueThroughClient(
  writeUrl: string,
  request: DeleteQueueRequest,
  settings: ClientSettings,
): Promise<void> {
  return withClient(writeUrl, settings, (client) => client.deleteQueue(request.name))
}

export type BulkClientAction = 'cancel' | 'resume' | 'delete'
export type BulkItemResult =
  | { kind: 'done' }
  | { kind: 'failed'; error: unknown }
  | { kind: 'skipped'; reason: string }
export type BulkBatchRequest = {
  action: BulkClientAction
  workflowIds: readonly string[]
  verify: (workflowIds: readonly string[]) => Promise<(string | null)[]>
  shouldStop: () => boolean
}
export type BulkReport = (workflowId: string, result: BulkItemResult) => boolean

export const maxBatchDeadlineMs = 600_000
export const verifyChunk = 20

export function batchDeadlineMs(callDeadlineMs: number, calls: number): number {
  return Math.min(callDeadlineMs * Math.max(calls, 1), maxBatchDeadlineMs)
}

async function bulkItem(
  client: DBOSClient,
  action: BulkClientAction,
  workflowId: string,
): Promise<void> {
  if (action === 'cancel') {
    return client.cancelWorkflow(workflowId, { cancelChildren: false })
  }
  if (action === 'resume') {
    await client.resumeWorkflow(workflowId)
    return
  }
  return client.deleteWorkflow(workflowId, false)
}

async function bulkLoop(
  client: DBOSClient,
  control: ClientControl,
  request: BulkBatchRequest,
  report: BulkReport,
): Promise<void> {
  const halted = () => control.aborted || request.shouldStop()
  for (let at = 0; at < request.workflowIds.length; at += verifyChunk) {
    if (halted()) {
      return
    }
    const chunk = request.workflowIds.slice(at, at + verifyChunk)
    const skips = await request.verify(chunk)
    if (skips.length !== chunk.length) {
      throw new Error('the state check answered for a different number of workflows than asked')
    }
    for (const [i, workflowId] of chunk.entries()) {
      if (halted()) {
        return
      }
      const skip = skips[i] as string | null
      if (skip !== null) {
        if (!report(workflowId, { kind: 'skipped', reason: skip })) {
          return
        }
        continue
      }
      let result: BulkItemResult = { kind: 'done' }
      control.calling = workflowId
      try {
        await bulkItem(client, request.action, workflowId)
      } catch (error) {
        result = {
          kind: 'failed',
          error: error ?? new Error('the DBOS client failed without an error'),
        }
      }
      control.calling = null
      if (control.aborted || !report(workflowId, result)) {
        return
      }
    }
  }
}

export function bulkThroughClientWith(
  create: ClientFactory,
  request: BulkBatchRequest,
  settings: ClientLimits,
  report: BulkReport,
): Promise<void> {
  return withClientFrom(create, settings, (client, control) =>
    bulkLoop(client, control, request, report),
  )
}

export function bulkThroughClient(
  writeUrl: string,
  request: BulkBatchRequest,
  settings: ClientSettings,
  report: BulkReport,
): Promise<void> {
  return bulkThroughClientWith(clientFactory(writeUrl, settings), request, settings, report)
}

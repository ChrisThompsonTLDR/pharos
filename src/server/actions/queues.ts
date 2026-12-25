import { waitingPhrase } from '../../queues/format'
import { type Principal, principalFor } from '../auth/gate'
import { activeWriteTarget, type ConnectionDeps } from '../connections/endpoints'
import { hasControlCharacter } from '../controlCharacters'
import {
  type QueueWaiting,
  queueWaitingCap,
  readEnqueueContext,
  readQueueWaiting,
} from '../dbos/read'
import {
  type AuditEntry,
  type AuditOutcome,
  type AuditParameterValue,
  recordAudit,
  recordOutcome,
} from './audit'
import { actionsSupported, actionsUnsupportedMessage } from './availability'
import { BadRequest, failureResponse, json, requestBody } from './cancel'
import {
  type ClientSettings,
  type DeleteQueueRequest,
  deleteQueueThroughClient,
  type RegisterQueueRequest,
  registerQueueThroughClient,
} from './client'
import { claimedConnection, connectionChanged } from './connectionCheck'
import {
  describeActionFailure,
  type Failure,
  isInDoubt,
  readFailureOf,
  unreachable,
} from './errors'
import {
  checkQueueName,
  checkQueueParameters,
  maxStoredQueueNameLength,
  type QueueParameters,
  QueueParametersError,
  type QueueRateLimitInput,
} from './queueParameters'
import {
  expectedCountOf,
  objectBody,
  requiredName,
  runStandalone,
  type StandaloneParsed,
  type StandaloneSeams,
  type StandaloneSpec,
  targetsOf,
} from './standalone'

export type RegisterQueueOutcome = {
  outcome: 'succeeded'
  action: 'register_queue'
  queueName: string
  alreadyRegistered: boolean
  affected: 1
}

export type RegisterQueueCommand = { name: string; parameters: QueueParameters }

export type RegisterQueueSeams = StandaloneSeams<RegisterQueueRequest, { existed: boolean }>

const registerSeams: RegisterQueueSeams = {
  perform: registerQueueThroughClient,
  writeTarget: activeWriteTarget,
  readContext: readEnqueueContext,
}

const wholeKeys = [
  'concurrency',
  'workerConcurrency',
  'partitionConcurrency',
  'partitionWorkerConcurrency',
  'minPollingIntervalMs',
] as const

function optionalNumber(fields: Record<string, unknown>, key: string): number | undefined {
  const value = fields[key]
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BadRequest(`${key} must be a number`)
  }
  return value
}

function optionalRateLimit(
  fields: Record<string, unknown>,
  key: string,
): QueueRateLimitInput | undefined {
  const value = fields[key]
  if (value === undefined) {
    return undefined
  }
  const parts =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const { limitPerPeriod, periodSec } = parts
  if (
    typeof limitPerPeriod !== 'number' ||
    !Number.isFinite(limitPerPeriod) ||
    typeof periodSec !== 'number' ||
    !Number.isFinite(periodSec)
  ) {
    throw new BadRequest(`${key} must have limitPerPeriod and periodSec as numbers`)
  }
  return { limitPerPeriod, periodSec }
}

export function parseRegisterQueueBody(body: unknown): StandaloneParsed<RegisterQueueCommand> {
  const fields = objectBody(body)
  const name = requiredName(fields, 'name', 256)
  const parameters: QueueParameters = {}
  for (const key of wholeKeys) {
    const value = optionalNumber(fields, key)
    if (value !== undefined) {
      parameters[key] = value
    }
  }
  const rateLimit = optionalRateLimit(fields, 'rateLimit')
  if (rateLimit !== undefined) {
    parameters.rateLimit = rateLimit
  }
  const partitionRateLimit = optionalRateLimit(fields, 'partitionRateLimit')
  if (partitionRateLimit !== undefined) {
    parameters.partitionRateLimit = partitionRateLimit
  }
  try {
    checkQueueName(name)
    checkQueueParameters(parameters)
  } catch (error) {
    if (error instanceof QueueParametersError) {
      throw new BadRequest(error.message)
    }
    throw error
  }
  const expectedCount = expectedCountOf(fields)
  const audited: Record<string, AuditParameterValue> = { name }
  for (const key of wholeKeys) {
    const value = parameters[key]
    if (value !== undefined) {
      audited[key] = value
    }
  }
  if (parameters.rateLimit !== undefined) {
    audited.rateLimit = parameters.rateLimit.limitPerPeriod
    audited.rateLimitPeriodSec = parameters.rateLimit.periodSec
  }
  if (parameters.partitionRateLimit !== undefined) {
    audited.partitionRateLimit = parameters.partitionRateLimit.limitPerPeriod
    audited.partitionRateLimitPeriodSec = parameters.partitionRateLimit.periodSec
  }
  audited.expectedCount = expectedCount
  return {
    command: { name, parameters },
    expectedCount,
    targetIds: [name],
    parameters: audited,
  }
}

const registerSpec: StandaloneSpec<
  RegisterQueueCommand,
  RegisterQueueRequest,
  { existed: boolean },
  RegisterQueueOutcome
> = {
  action: 'register_queue',
  unit: 'queue',
  nothingDone: 'No queue was registered.',
  parse: parseRegisterQueueBody,
  plan: (command) => ({
    call: { name: command.name, parameters: command.parameters },
    targetIds: [command.name],
    parameters: {},
    extra: { queueName: command.name },
  }),
  succeeded: (command, _plan, result) => ({
    outcome: 'succeeded',
    action: 'register_queue',
    queueName: command.name,
    alreadyRegistered: result.existed,
    affected: 1,
  }),
}

export function registerQueueEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: RegisterQueueSeams = registerSeams,
): Promise<Response> {
  return runStandalone(deps, request, seams, registerSpec)
}

export type DeleteQueueScopeView = {
  name: string
  application: string | null
  enqueued: number
  pending: number
  waiting: number
  capped: boolean
}

export type DeleteQueueOutcome = {
  outcome: 'succeeded'
  action: 'delete_queue'
  queueName: string
  waiting: number
  capped: boolean
  note: string | null
}

export type DeleteQueueSeams = {
  perform: (writeUrl: string, call: DeleteQueueRequest, settings: ClientSettings) => Promise<void>
  target: typeof activeWriteTarget
  readWaiting: typeof readQueueWaiting
}

const deleteSeams: DeleteQueueSeams = {
  perform: deleteQueueThroughClient,
  target: activeWriteTarget,
  readWaiting: readQueueWaiting,
}

export function storedQueueName(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value === '' ||
    value.length > maxStoredQueueNameLength ||
    hasControlCharacter(value)
  ) {
    throw new BadRequest(
      `name must be 1 to ${maxStoredQueueNameLength} characters without control characters`,
    )
  }
  return value
}

export function parseDeleteQueueBody(body: unknown): {
  name: string
  expectedCount: number
  connectionId: string
} {
  const fields = objectBody(body)
  const name = storedQueueName(fields.name)
  const expected = fields.expectedCount
  if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0) {
    throw new BadRequest(
      'expectedCount must be the whole number of waiting workflows the person confirmed, which may be 0',
    )
  }
  const connectionId = claimedConnection(fields)
  if (connectionId === null) {
    throw new BadRequest(
      'connectionId must be the id of the connection the confirmation was shown on, so the queue of another connection is never deleted',
    )
  }
  return { name, expectedCount: expected, connectionId }
}

type Resolved = {
  connectionId: string
  connectionName: string
  readUrl: string
  writeUrl: string | null
  schemaVersion: number
  view: DeleteQueueScopeView
}

type Resolution =
  | { ok: true; value: Resolved }
  | { ok: false; failure: Failure; resolved: Partial<Resolved> }

async function resolve(
  deps: ConnectionDeps,
  principal: Principal,
  name: string,
  seams: DeleteQueueSeams,
): Promise<Resolution> {
  const target = await seams.target(deps, principal)
  if (target.state === 'none') {
    return {
      ok: false,
      resolved: {},
      failure: {
        status: 409,
        error: 'no_active_connection',
        message: 'no DBOS connection is active',
      },
    }
  }
  if (target.state === 'unusable') {
    return {
      ok: false,
      resolved: {},
      failure: { status: 409, error: 'connection_unusable', message: target.message },
    }
  }
  const known = { connectionId: target.connectionId, connectionName: target.connection }
  let found: QueueWaiting
  try {
    found = await seams.readWaiting(target.readUrl, name, {
      statementTimeoutMs: deps.statementTimeoutMs,
      poolSize: deps.poolSize,
    })
  } catch (error) {
    const reported = readFailureOf(error)
    if (reported === null) {
      console.error('the queue could not be read before an action', error)
    }
    return { ok: false, resolved: known, failure: reported ?? unreachable(error) }
  }
  if (!actionsSupported(found.schemaVersion)) {
    return {
      ok: false,
      resolved: known,
      failure: {
        status: 409,
        error: 'actions_unsupported_schema',
        message: actionsUnsupportedMessage(found.schemaVersion),
      },
    }
  }
  if (!found.registered) {
    return {
      ok: false,
      resolved: known,
      failure: {
        status: 404,
        error: 'not_found',
        message: 'This queue is no longer registered in the DBOS database.',
      },
    }
  }
  return {
    ok: true,
    value: {
      ...known,
      readUrl: target.readUrl,
      writeUrl: target.writeUrl,
      schemaVersion: found.schemaVersion,
      view: {
        name,
        application: found.application,
        enqueued: found.enqueued,
        pending: found.pending,
        waiting: found.enqueued + found.pending,
        capped: found.capped,
      },
    },
  }
}

export async function deleteQueueScopeEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: DeleteQueueSeams = deleteSeams,
): Promise<Response> {
  const principal = await principalFor(deps, request)
  let name: string
  try {
    name = storedQueueName(new URL(request.url).searchParams.get('name'))
  } catch (error) {
    if (error instanceof BadRequest) {
      return failureResponse({ status: 400, error: 'bad_request', message: error.message })
    }
    throw error
  }
  const resolution = await resolve(deps, principal, name, seams)
  if (!resolution.ok) {
    return failureResponse(resolution.failure)
  }
  return json(200, resolution.value.view)
}

export async function deleteQueueEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: DeleteQueueSeams = deleteSeams,
): Promise<Response> {
  const principal = await principalFor(deps, request)
  const entry: AuditEntry = {
    actor: principal.username,
    actorId: principal.userId,
    actorRole: principal.role,
    action: 'delete_queue',
    connectionId: null,
    connectionName: null,
    targetIds: [],
    parameters: {},
    outcome: 'refused',
    message: null,
  }
  const refuse = async (
    failure: Failure,
    changes: Partial<AuditEntry>,
    extra: Record<string, unknown> = {},
  ): Promise<Response> => {
    try {
      await recordAudit(deps.pool, {
        ...entry,
        ...changes,
        outcome: 'refused',
        message: failure.message,
      })
    } catch (error) {
      console.error('the audit entry of a refused action could not be written', error)
      return failureResponse(
        {
          status: 500,
          error: 'audit_failed',
          message: `The action was refused (${failure.message}), but its audit entry could not be written: ${describeActionFailure(error)}`,
        },
        { outcome: 'refused' },
      )
    }
    return failureResponse(failure, extra)
  }

  let raw: unknown
  let parsed: ReturnType<typeof parseDeleteQueueBody>
  try {
    raw = await requestBody(request)
    parsed = parseDeleteQueueBody(raw)
  } catch (error) {
    if (error instanceof BadRequest) {
      return refuse(
        { status: 400, error: 'bad_request', message: error.message },
        { targetIds: targetsOf(raw) },
      )
    }
    throw error
  }
  const parameters: Record<string, AuditParameterValue> = {
    name: parsed.name,
    expectedCount: parsed.expectedCount,
  }
  const base = { targetIds: [parsed.name], parameters }
  const resolution = await resolve(deps, principal, parsed.name, seams)
  if (!resolution.ok) {
    const { connectionId = null, connectionName = null } = resolution.resolved
    return refuse(resolution.failure, { ...base, connectionId, connectionName })
  }
  const { value } = resolution
  const moved = await connectionChanged(deps.pool, parsed.connectionId, {
    id: value.connectionId,
    name: value.connectionName,
  })
  if (moved !== null) {
    return refuse(moved, {
      ...base,
      connectionId: value.connectionId,
      connectionName: value.connectionName,
    })
  }
  const context = {
    connectionId: value.connectionId,
    connectionName: value.connectionName,
    targetIds: [parsed.name],
    parameters: {
      ...parameters,
      enqueued: value.view.enqueued,
      pending: value.view.pending,
      waiting: value.view.waiting,
      affected: 1,
    },
  }
  if (value.writeUrl === null) {
    return refuse(
      {
        status: 409,
        error: 'no_write_credential',
        message:
          'This connection has no write credential, so it cannot change queues. Add a write URL to the connection first.',
      },
      context,
    )
  }
  if (parsed.expectedCount !== value.view.waiting) {
    return refuse(
      {
        status: 409,
        error: 'count_changed',
        message: `The confirmation was for ${waitingPhrase(parsed.expectedCount, parsed.expectedCount > queueWaitingCap)}, but the queue now has ${waitingPhrase(value.view.waiting, value.view.capped)}. Nothing was deleted; review the new count and confirm again.`,
      },
      context,
      { affected: value.view.waiting },
    )
  }
  try {
    await recordAudit(deps.pool, {
      ...entry,
      ...context,
      outcome: 'attempted',
      message: 'recorded before the DBOS client runs',
    })
  } catch (error) {
    console.error('the audit entry of an attempt could not be written', error)
    return failureResponse(
      {
        status: 500,
        error: 'audit_failed',
        message: `The action was not started because its audit entry could not be written: ${describeActionFailure(error)}. Nothing was changed.`,
      },
      { outcome: 'not_started' },
    )
  }
  const finish = async (
    outcome: Extract<AuditOutcome, 'succeeded' | 'failed' | 'attempted'>,
    message: string | null,
    response: () => Response,
  ): Promise<Response> => {
    try {
      await recordOutcome(deps.pool, { ...entry, ...context, outcome, message })
    } catch (error) {
      console.error('the audit entry of an action outcome could not be written', error)
      return failureResponse(
        {
          status: 500,
          error: 'audit_failed',
          message: `The action ${outcome}${message === null ? '' : ` (${message})`}, but its outcome could not be written to the audit log: ${describeActionFailure(error)}. The attempt is recorded.`,
        },
        { outcome },
      )
    }
    return response()
  }
  try {
    await seams.perform(
      value.writeUrl,
      { name: parsed.name },
      {
        deadlineMs: deps.actionTimeoutMs,
        statementTimeoutMs: deps.statementTimeoutMs,
        schemaVersion: value.schemaVersion,
      },
    )
  } catch (error) {
    const message = describeActionFailure(error)
    console.error('a queue delete through the DBOS client failed', message)
    return finish(isInDoubt(error) ? 'attempted' : 'failed', message, () =>
      failureResponse({ status: 502, error: 'action_failed', message }),
    )
  }
  let note: string | null = null
  try {
    const remaining = await seams.readWaiting(value.readUrl, parsed.name, {
      statementTimeoutMs: deps.statementTimeoutMs,
      poolSize: deps.poolSize,
    })
    if (remaining.registered) {
      const message =
        'The deletion ran, but the queue is registered again. The most likely cause is an application bound to this queue that registers it when it starts or when it finds the row missing; check which application serves it before trying again.'
      console.error('a deleted queue was still found after the delete')
      return finish('failed', message, () =>
        failureResponse({ status: 502, error: 'action_failed', message }),
      )
    }
  } catch (error) {
    note = `The queue could not be read back to confirm that it is gone: ${describeActionFailure(error)}`
  }
  const done: DeleteQueueOutcome = {
    outcome: 'succeeded',
    action: 'delete_queue',
    queueName: parsed.name,
    waiting: value.view.waiting,
    capped: value.view.capped,
    note,
  }
  return finish('succeeded', note, () => json(200, done))
}

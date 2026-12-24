import { randomUUID } from 'node:crypto'
import type { Principal } from '../auth/gate'
import {
  type ActiveReadTarget,
  type ActiveWriteTarget,
  activeReadTarget,
  activeWriteTarget,
  type ConnectionDeps,
} from '../connections/endpoints'
import { hasControlCharacter } from '../controlCharacters'
import { type ForkContext, readForkContext, type StoredStep } from '../dbos/read'
import {
  type AuditEntry,
  type AuditOutcome,
  type AuditParameterValue,
  recordAudit,
  recordOutcome,
} from './audit'
import { actionsSupported, actionsUnsupportedMessage, stateRefusal } from './availability'
import {
  BadRequest,
  failureResponse,
  json,
  requestBody,
  scopeOf,
  signedIn,
  validWorkflowId,
} from './cancel'
import { forkThroughClient } from './client'
import { connectionChanged, connectionOfScope } from './connectionCheck'
import {
  describeActionFailure,
  type Failure,
  isInDoubt,
  readFailureOf,
  unreachable,
} from './errors'

const maxScopeLength = 100
const maxStep = 2_147_483_647
const maxNameLength = 256

export type ForkScopeView = {
  workflowId: string
  status: string
  affected: 1
  scope: string
  name: string
  queue: string | null
  applicationName: string | null
  applicationVersion: string | null
  steps: StoredStep[]
  stepsTruncated: boolean
  queues: string[]
  queuesTruncated: boolean
}

export type ForkOutcome = {
  outcome: 'succeeded'
  action: 'fork'
  workflowId: string
  newWorkflowId: string
  affected: 1
  startStep: number
  statusAfter: string | null
  queueAfter: string | null
  applicationVersionAfter: string | null
  applicationNameAfter: string | null
  note: string | null
}

type Command = { startStep: number; applicationVersion?: string; queueName?: string }

type Resolved = {
  connectionId: string
  connectionName: string
  readUrl: string
  writeUrl: string | null
  schemaVersion: number
  workflowId: string
  status: string
  scope: string
  context: Extract<ForkContext, { found: true }>
}

type Target = Exclude<ActiveReadTarget, { state: 'none' | 'unusable' }> & {
  connectionId?: string
  writeUrl?: string | null
}

export type ForkSeams = {
  fork: typeof forkThroughClient
  writeTarget: typeof activeWriteTarget
  readTarget: typeof activeReadTarget
}

const realSeams: ForkSeams = {
  fork: forkThroughClient,
  writeTarget: activeWriteTarget,
  readTarget: activeReadTarget,
}

type Resolution =
  | { ok: true; value: Resolved }
  | { ok: false; failure: Failure; resolved: Partial<Resolved> }

function unavailable(target: ActiveReadTarget | ActiveWriteTarget): Failure | null {
  if (target.state === 'none') {
    return { status: 409, error: 'no_active_connection', message: 'no DBOS connection is active' }
  }
  if (target.state === 'unusable') {
    return { status: 409, error: 'connection_unusable', message: target.message }
  }
  return null
}

function storedStepsText(steps: readonly StoredStep[], truncated: boolean): string {
  const first = steps[0]
  const last = steps.at(-1)
  if (first === undefined || last === undefined) {
    return 'This workflow has no recorded steps, so only the beginning (step 0) can be chosen.'
  }
  return `Its stored steps start at ${first.id} and ${truncated ? `go past ${last.id}` : `end at ${last.id}`}. Step 0 means the beginning.`
}

async function resolve(
  deps: ConnectionDeps,
  target: Target,
  workflowId: string,
  startStep: number | null,
): Promise<Resolution> {
  const known = {
    connectionId: target.connectionId,
    connectionName: target.connection,
  }
  let found: ForkContext
  try {
    found = await readForkContext(
      target.readUrl,
      { workflowId, withSteps: true, startStep },
      { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize },
    )
  } catch (error) {
    const reported = readFailureOf(error)
    if (reported === null) {
      console.error('the workflow could not be read before an action', error)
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
  if (!found.found) {
    return {
      ok: false,
      resolved: known,
      failure: {
        status: 404,
        error: 'not_found',
        message: 'This workflow no longer exists in the DBOS database.',
      },
    }
  }
  const refusal = stateRefusal('fork', found.workflow.status)
  if (refusal !== null) {
    return {
      ok: false,
      resolved: known,
      failure: { status: 409, error: 'not_applicable', message: refusal },
    }
  }
  if (startStep !== null && startStep !== 0 && found.startStepStored !== true) {
    return {
      ok: false,
      resolved: known,
      failure: {
        status: 409,
        error: 'unknown_step',
        message: `Step ${startStep} is not a step of this workflow, so a fork at it would keep every step and run none. Nothing was created. ${storedStepsText(found.steps, found.stepsTruncated)}`,
      },
    }
  }
  return {
    ok: true,
    value: {
      ...known,
      readUrl: target.readUrl,
      writeUrl: target.writeUrl ?? null,
      schemaVersion: found.schemaVersion,
      workflowId,
      status: found.workflow.status,
      scope: scopeOf(target.connectionId, [
        found.workflow.id,
        found.workflow.status,
        found.workflow.updatedAt,
        String(found.steps.length),
      ]),
      context: found,
    },
  }
}

export async function forkScopeEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: ForkSeams = realSeams,
): Promise<Response> {
  await signedIn(deps, request)
  let workflowId: string
  try {
    workflowId = validWorkflowId(new URL(request.url).searchParams.get('id'))
  } catch (error) {
    if (error instanceof BadRequest) {
      return failureResponse({ status: 400, error: 'bad_request', message: error.message })
    }
    throw error
  }
  const target = await seams.readTarget(deps, request)
  const missing = unavailable(target)
  if (missing !== null || target.state !== 'ready') {
    return failureResponse(missing as Failure)
  }
  const resolution = await resolve(deps, target, workflowId, null)
  if (!resolution.ok) {
    return failureResponse(resolution.failure)
  }
  const { context } = resolution.value
  const view: ForkScopeView = {
    workflowId,
    status: resolution.value.status,
    affected: 1,
    scope: resolution.value.scope,
    name: context.workflow.name,
    queue: context.workflow.queue,
    applicationName: context.workflow.applicationName,
    applicationVersion: context.workflow.applicationVersion,
    steps: context.steps,
    stepsTruncated: context.stepsTruncated,
    queues: context.queues,
    queuesTruncated: context.queuesTruncated,
  }
  return json(200, view)
}

type Parsed = { workflowId: string; expectedCount: number; expectedScope: string }

function optionalName(fields: Record<string, unknown>, key: string): string | undefined {
  const value = fields[key]
  if (value === undefined) {
    return undefined
  }
  if (
    typeof value !== 'string' ||
    value === '' ||
    value.length > maxNameLength ||
    hasControlCharacter(value)
  ) {
    throw new BadRequest(
      `${key} must be left out or be 1 to ${maxNameLength} characters without control characters`,
    )
  }
  return value
}

function parseBody(body: unknown): { parsed: Parsed; command: Command } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequest('the request body must be a JSON object')
  }
  const fields = body as Record<string, unknown>
  const workflowId = validWorkflowId(fields.id)
  const expected = fields.expectedCount
  if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1) {
    throw new BadRequest('expectedCount must be the whole number of workflows the person confirmed')
  }
  const scope = fields.scope
  if (typeof scope !== 'string' || scope === '' || scope.length > maxScopeLength) {
    throw new BadRequest('scope must be the scope value the confirmation showed')
  }
  const given = fields.startStep
  if (typeof given !== 'number' || !Number.isInteger(given) || given < 0 || given > maxStep) {
    throw new BadRequest(
      `startStep is required and must be a whole step number between 0 and ${maxStep.toLocaleString('en-US')}, as stored for the workflow`,
    )
  }
  const applicationVersion = optionalName(fields, 'applicationVersion')
  const queueName = optionalName(fields, 'queueName')
  return {
    parsed: { workflowId, expectedCount: expected, expectedScope: scope },
    command: {
      startStep: given,
      ...(applicationVersion === undefined ? {} : { applicationVersion }),
      ...(queueName === undefined ? {} : { queueName }),
    },
  }
}

function targetOf(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || !('id' in body)) {
    return []
  }
  try {
    return [validWorkflowId((body as { id: unknown }).id)]
  } catch {
    return []
  }
}

type After = Pick<
  ForkOutcome,
  'statusAfter' | 'queueAfter' | 'applicationVersionAfter' | 'applicationNameAfter'
>

export async function forkEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: ForkSeams = realSeams,
): Promise<Response> {
  const principal: Principal = await signedIn(deps, request)
  const entry: AuditEntry = {
    actor: principal.username,
    actorId: principal.userId,
    actorRole: principal.role,
    action: 'fork',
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
  let parsed: Parsed
  let command: Command
  try {
    raw = await requestBody(request)
    ;({ parsed, command } = parseBody(raw))
  } catch (error) {
    if (error instanceof BadRequest) {
      return refuse(
        { status: 400, error: 'bad_request', message: error.message },
        { targetIds: targetOf(raw) },
      )
    }
    throw error
  }
  const parameters: Record<string, AuditParameterValue> = {
    startStep: command.startStep,
    ...(command.applicationVersion === undefined
      ? {}
      : { applicationVersion: command.applicationVersion }),
    ...(command.queueName === undefined ? {} : { queueName: command.queueName }),
    expectedCount: parsed.expectedCount,
    scope: parsed.expectedScope,
  }
  const base = { targetIds: [parsed.workflowId], parameters }

  const target = await seams.writeTarget(deps, principal)
  const missing = unavailable(target)
  if (missing !== null || target.state !== 'ready') {
    return refuse(missing as Failure, base)
  }
  const resolution = await resolve(deps, target, parsed.workflowId, command.startStep)
  if (!resolution.ok) {
    const { connectionId = null, connectionName = null } = resolution.resolved
    return refuse(resolution.failure, { ...base, connectionId, connectionName })
  }
  const { value } = resolution
  const newWorkflowId = randomUUID()
  const context = {
    connectionId: value.connectionId,
    connectionName: value.connectionName,
    targetIds: [parsed.workflowId],
    parameters: { ...parameters, newWorkflowId, affected: 1 },
  }
  const moved = await connectionChanged(deps.pool, connectionOfScope(parsed.expectedScope), {
    id: value.connectionId,
    name: value.connectionName,
  })
  if (moved !== null) {
    return refuse(moved, context)
  }
  if (value.writeUrl === null) {
    return refuse(
      {
        status: 409,
        error: 'no_write_credential',
        message:
          'This connection has no write credential, so it cannot change workflows. Add a write URL to the connection first.',
      },
      context,
    )
  }
  if (parsed.expectedCount !== 1) {
    return refuse(
      {
        status: 409,
        error: 'count_changed',
        message: `The confirmation was for ${parsed.expectedCount} workflows, but a fork always reads exactly 1, the one named in the request. Nothing was created; confirm again.`,
      },
      context,
      { affected: 1, scope: value.scope },
    )
  }
  if (parsed.expectedScope !== value.scope) {
    return refuse(
      {
        status: 409,
        error: 'count_changed',
        message: `The workflow changed after the confirmation was shown (it is now ${value.status}). Nothing was created; review it and confirm again.`,
      },
      context,
      { affected: 1, scope: value.scope },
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
        message: `The action was not started because its audit entry could not be written: ${describeActionFailure(error)}. Nothing was created.`,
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
        { outcome, newWorkflowId },
      )
    }
    return response()
  }
  try {
    await seams.fork(
      value.writeUrl,
      { workflowId: parsed.workflowId, newWorkflowId, ...command },
      {
        deadlineMs: deps.actionTimeoutMs,
        statementTimeoutMs: deps.statementTimeoutMs,
        schemaVersion: value.schemaVersion,
      },
    )
  } catch (error) {
    const message = describeActionFailure(error)
    console.error('a fork through the DBOS client failed', message)
    return finish(isInDoubt(error) ? 'attempted' : 'failed', message, () =>
      failureResponse({ status: 502, error: 'action_failed', message }),
    )
  }
  let after: After = {
    statusAfter: null,
    queueAfter: null,
    applicationVersionAfter: null,
    applicationNameAfter: null,
  }
  let note: string | null = null
  try {
    const read = await readForkContext(
      value.readUrl,
      { workflowId: newWorkflowId, withSteps: false, startStep: null },
      { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize },
    )
    if (read.found) {
      after = {
        statusAfter: read.workflow.status,
        queueAfter: read.workflow.queue,
        applicationVersionAfter: read.workflow.applicationVersion,
        applicationNameAfter: read.workflow.applicationName,
      }
    } else {
      note = 'The new workflow could not be found after the fork.'
    }
  } catch (error) {
    note = `The new workflow could not be read after the fork: ${describeActionFailure(error)}`
  }
  const done: ForkOutcome = {
    outcome: 'succeeded',
    action: 'fork',
    workflowId: parsed.workflowId,
    newWorkflowId,
    affected: 1,
    startStep: command.startStep,
    ...after,
    note,
  }
  return finish('succeeded', note, () => json(200, done))
}

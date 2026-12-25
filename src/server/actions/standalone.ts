import { type Principal, principalFor } from '../auth/gate'
import type { ActiveWriteTarget, ConnectionDeps } from '../connections/endpoints'
import { hasControlCharacter } from '../controlCharacters'
import type { EnqueueContext, ReadSettings } from '../dbos/read'
import {
  type AuditEntry,
  type AuditOutcome,
  type AuditParameterValue,
  recordAudit,
  recordOutcome,
} from './audit'
import { actionsSupported, actionsUnsupportedMessage } from './availability'
import { BadRequest, failureResponse, json, requestBody, validWorkflowId } from './cancel'
import type { ClientSettings } from './client'
import { type ActiveConnection, claimedConnection, connectionChanged } from './connectionCheck'
import {
  describeActionFailure,
  type Failure,
  isInDoubt,
  readFailureOf,
  unreachable,
} from './errors'
import { PortableJsonError } from './portable'

export type ContextBase = { schemaVersion: number }

export type StandaloneSeams<
  Call,
  Result,
  Ctx extends ContextBase = EnqueueContext,
  Command = unknown,
> = {
  perform: (writeUrl: string, call: Call, settings: ClientSettings) => Promise<Result>
  writeTarget: (deps: ConnectionDeps, principal: Principal) => Promise<ActiveWriteTarget>
  readContext: (url: string, settings: ReadSettings, command: Command) => Promise<Ctx>
}

export type StandaloneParsed<Command> = {
  command: Command
  expectedCount: number
  targetIds: string[]
  parameters: Record<string, AuditParameterValue>
}

export type StandalonePlan<Call> = {
  call: Call
  targetIds: string[]
  parameters: Record<string, AuditParameterValue>
  extra: Record<string, unknown>
  affected?: number
}

export type StandaloneSpec<
  Command,
  Call,
  Result,
  Outcome,
  Ctx extends ContextBase = EnqueueContext,
> = {
  action: string
  nothingDone: string
  unit: string
  bindsConnection?: boolean
  parse: (body: unknown) => StandaloneParsed<Command>
  rawTargets?: (body: unknown) => string[]
  precheck?: (
    deps: ConnectionDeps,
    command: Command,
    context: Ctx,
    connection: ActiveConnection,
  ) => Promise<Failure | null>
  plan: (command: Command, context: Ctx) => StandalonePlan<Call> | Failure
  succeeded: (command: Command, plan: StandalonePlan<Call>, result: Result) => Outcome
  recorded?: (command: Command, plan: StandalonePlan<Call>, result: Result) => string
  verify?: (command: Command, after: Ctx) => string | null
}

function unavailable(target: ActiveWriteTarget): Failure | null {
  if (target.state === 'none') {
    return { status: 409, error: 'no_active_connection', message: 'no DBOS connection is active' }
  }
  if (target.state === 'unusable') {
    return { status: 409, error: 'connection_unusable', message: target.message }
  }
  return null
}

export function requiredName(fields: Record<string, unknown>, key: string, max: number): string {
  const value = fields[key]
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.length > max ||
    hasControlCharacter(value)
  ) {
    throw new BadRequest(
      `${key} must be 1 to ${max} characters, not only spaces, without control characters`,
    )
  }
  return value
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function requestIdOf(fields: Record<string, unknown>): string {
  const value = fields.requestId
  if (typeof value !== 'string' || !uuid.test(value)) {
    throw new BadRequest(
      'requestId must be the UUID the form made for this confirmation, so a retry cannot repeat the action',
    )
  }
  return value.toLowerCase()
}

export function optionalName(
  fields: Record<string, unknown>,
  key: string,
  max: number,
): string | undefined {
  return fields[key] === undefined ? undefined : requiredName(fields, key, max)
}

export function requiredText(fields: Record<string, unknown>, key: string): string {
  const value = fields[key]
  if (typeof value !== 'string') {
    throw new BadRequest(`${key} must be the JSON text the person typed`)
  }
  return value
}

export function expectedCountOf(fields: Record<string, unknown>): number {
  const expected = fields.expectedCount
  if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1) {
    throw new BadRequest('expectedCount must be the whole number of items the person confirmed')
  }
  return expected
}

export function objectBody(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequest('the request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

export function portableBadRequest<T>(parse: () => T): T {
  try {
    return parse()
  } catch (error) {
    if (error instanceof PortableJsonError) {
      throw new BadRequest(error.message)
    }
    throw error
  }
}

export function validDestination(fields: Record<string, unknown>): string {
  const id = fields.destinationId
  try {
    if (typeof id === 'string' && id.trim() === '' && id !== '') {
      throw new BadRequest('id must not be only spaces')
    }
    return validWorkflowId(id)
  } catch (error) {
    if (error instanceof BadRequest) {
      throw new BadRequest(error.message.replace(/^id /, 'destinationId '))
    }
    throw error
  }
}

export function targetsOf(body: unknown): string[] {
  if (typeof body !== 'object' || body === null) {
    return []
  }
  const fields = body as { destinationId?: unknown; name?: unknown }
  try {
    return [validWorkflowId(fields.destinationId ?? fields.name)]
  } catch {
    return []
  }
}

export async function readContextOrRefusal<Ctx extends ContextBase>(
  deps: ConnectionDeps,
  readUrl: string,
  readContext: (url: string, settings: ReadSettings) => Promise<Ctx>,
): Promise<{ failure: Failure } | { context: Ctx }> {
  let context: Ctx
  try {
    context = await readContext(readUrl, {
      statementTimeoutMs: deps.statementTimeoutMs,
      poolSize: deps.poolSize,
    })
  } catch (error) {
    const reported = readFailureOf(error)
    if (reported === null) {
      console.error('the DBOS database could not be read before an action', error)
    }
    return { failure: reported ?? unreachable(error) }
  }
  if (!actionsSupported(context.schemaVersion)) {
    return {
      failure: {
        status: 409,
        error: 'actions_unsupported_schema',
        message: actionsUnsupportedMessage(context.schemaVersion),
      },
    }
  }
  return { context }
}

export async function runStandalone<
  Command,
  Call,
  Result,
  Outcome,
  Ctx extends ContextBase = EnqueueContext,
>(
  deps: ConnectionDeps,
  request: Request,
  seams: StandaloneSeams<Call, Result, Ctx, Command>,
  spec: StandaloneSpec<Command, Call, Result, Outcome, Ctx>,
): Promise<Response> {
  const principal: Principal = await principalFor(deps, request)
  const entry: AuditEntry = {
    actor: principal.username,
    actorId: principal.userId,
    actorRole: principal.role,
    action: spec.action,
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
  let parsed: StandaloneParsed<Command>
  let claimed: string | null = null
  try {
    raw = await requestBody(request)
    parsed = spec.parse(raw)
    if (spec.bindsConnection === true) {
      claimed = claimedConnection(objectBody(raw))
      if (claimed === null) {
        throw new BadRequest(
          'connectionId must be the id of the connection this form was opened on, so the action cannot run against another one',
        )
      }
    }
  } catch (error) {
    if (error instanceof BadRequest) {
      return refuse(
        { status: 400, error: 'bad_request', message: error.message },
        { targetIds: (spec.rawTargets ?? targetsOf)(raw) },
      )
    }
    throw error
  }
  const base = { targetIds: parsed.targetIds, parameters: parsed.parameters }

  const target = await seams.writeTarget(deps, principal)
  const missing = unavailable(target)
  if (missing !== null || target.state !== 'ready') {
    return refuse(missing as Failure, base)
  }
  const known = { connectionId: target.connectionId, connectionName: target.connection }
  const moved = await connectionChanged(deps.pool, claimed, {
    id: target.connectionId,
    name: target.connection,
  })
  if (moved !== null) {
    return refuse(moved, { ...base, ...known })
  }
  const checked = await readContextOrRefusal(deps, target.readUrl, (url, settings) =>
    seams.readContext(url, settings, parsed.command),
  )
  if ('failure' in checked) {
    return refuse(checked.failure, { ...base, ...known })
  }
  const refused =
    spec.precheck === undefined
      ? null
      : await spec.precheck(deps, parsed.command, checked.context, {
          id: target.connectionId,
          name: target.connection,
        })
  if (refused !== null) {
    return refuse(refused, { ...base, ...known })
  }
  const planned = spec.plan(parsed.command, checked.context)
  if ('error' in planned) {
    return refuse(planned, { ...base, ...known })
  }
  const plan = planned
  const affected = plan.affected ?? 1
  const context = {
    ...known,
    targetIds: plan.targetIds,
    parameters: { ...parsed.parameters, ...plan.parameters, affected },
  }
  if (target.writeUrl === null) {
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
  if (parsed.expectedCount !== affected) {
    return refuse(
      {
        status: 409,
        error: 'count_changed',
        message: `The confirmation was for ${parsed.expectedCount} ${spec.unit}${parsed.expectedCount === 1 ? '' : 's'}, but this action handles ${affected}. ${spec.nothingDone} Confirm again.`,
      },
      context,
      { affected },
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
        message: `The action was not started because its audit entry could not be written: ${describeActionFailure(error)}. ${spec.nothingDone}`,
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
      const parameters =
        outcome === 'attempted'
          ? Object.fromEntries(
              Object.entries(context.parameters).filter(([key]) => key !== 'requestId'),
            )
          : context.parameters
      await recordOutcome(deps.pool, { ...entry, ...context, parameters, outcome, message })
    } catch (error) {
      console.error('the audit entry of an action outcome could not be written', error)
      return failureResponse(
        {
          status: 500,
          error: 'audit_failed',
          message: `The action ${outcome}${message === null ? '' : ` (${message})`}, but its outcome could not be written to the audit log: ${describeActionFailure(error)}. The attempt is recorded.`,
        },
        { outcome, ...plan.extra },
      )
    }
    return response()
  }
  let result: Result
  try {
    result = await seams.perform(target.writeUrl, plan.call, {
      deadlineMs: deps.actionTimeoutMs,
      statementTimeoutMs: deps.statementTimeoutMs,
      schemaVersion: checked.context.schemaVersion,
    })
  } catch (error) {
    const message = describeActionFailure(error)
    console.error(`a ${spec.action} through the DBOS client failed`, message)
    return finish(isInDoubt(error) ? 'attempted' : 'failed', message, () =>
      failureResponse({ status: 502, error: 'action_failed', message }),
    )
  }
  if (spec.verify !== undefined) {
    const verify = spec.verify
    let missing: string | null
    try {
      const after = await seams.readContext(
        target.readUrl,
        { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize },
        parsed.command,
      )
      missing = verify(parsed.command, after)
    } catch (error) {
      missing = `the result could not be read back: ${describeActionFailure(error)}`
    }
    if (missing !== null) {
      const message = `The client reported success, but ${missing}`
      return finish('failed', message, () =>
        failureResponse({ status: 502, error: 'action_failed', message }),
      )
    }
  }
  return finish('succeeded', spec.recorded?.(parsed.command, plan, result) ?? null, () =>
    json(200, spec.succeeded(parsed.command, plan, result)),
  )
}

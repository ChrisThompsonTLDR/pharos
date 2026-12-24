import { createHash } from 'node:crypto'
import { type Principal, principalOf } from '../auth/gate'
import { activeWriteTarget, type ConnectionDeps } from '../connections/endpoints'
import { hasControlCharacter } from '../controlCharacters'
import { countCap, readCancelScope } from '../dbos/read'
import { InvalidJsonBodyError, readJsonBody } from '../requestBody'
import {
  type AuditEntry,
  type AuditOutcome,
  type AuditParameterValue,
  recordAudit,
  recordOutcome,
} from './audit'
import { actionsSupported, actionsUnsupportedMessage, cancelableStatuses } from './availability'
import { cancelThroughClient } from './client'
import { bindScope, connectionChanged, connectionOfScope } from './connectionCheck'
import {
  describeActionFailure,
  type Failure,
  isInDoubt,
  readFailureOf,
  unreachable,
} from './errors'

export const scopeCap = countCap
const maxIdLength = 1_024
const scopeHashLength = 64
const maxScopeLength = 100

export type CancelScopeView = {
  workflowId: string
  status: string
  includesChildren: boolean
  affected: number
  scope: string
}

export type CancelOutcome = {
  outcome: 'succeeded'
  action: 'cancel'
  workflowId: string
  affected: number
}

type Resolved = {
  connectionId: string
  connectionName: string
  writeUrl: string | null
  schemaVersion: number
  workflowId: string
  status: string
  affectedIds: string[]
  scope: string
}

export type Seams = {
  perform: typeof cancelThroughClient
  target: typeof activeWriteTarget
}

const realSeams: Seams = { perform: cancelThroughClient, target: activeWriteTarget }

const sdkLeavesAlone = new Set(['SUCCESS', 'ERROR'])

export function scopeOf(connectionId: string, ids: readonly string[]): string {
  const hash = createHash('sha256')
    .update([`connection:${connectionId}`, ...[...ids].sort()].join('\n'))
    .digest('hex')
    .slice(0, scopeHashLength)
  return bindScope(connectionId, hash)
}

export function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

export function failureResponse(failure: Failure, extra: Record<string, unknown> = {}): Response {
  return json(failure.status, { error: failure.error, message: failure.message, ...extra })
}

export class BadRequest extends Error {}

export function validWorkflowId(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.length > maxIdLength) {
    throw new BadRequest(`id must be 1 to ${maxIdLength} characters`)
  }
  if (hasControlCharacter(value)) {
    throw new BadRequest('id must not contain control characters')
  }
  return value
}

type Resolution =
  | { ok: true; value: Resolved }
  | { ok: false; failure: Failure; resolved: Partial<Resolved> }

async function resolve(
  deps: ConnectionDeps,
  principal: Principal,
  workflowId: string,
  includeChildren: boolean,
  seams: Seams,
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
  let scope: Awaited<ReturnType<typeof readCancelScope>>
  try {
    scope = await readCancelScope(
      target.readUrl,
      { workflowId, includeChildren, cap: scopeCap },
      { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize },
    )
  } catch (error) {
    const reported = readFailureOf(error)
    if (reported === null) {
      console.error('the workflow could not be read before an action', error)
    }
    return { ok: false, resolved: known, failure: reported ?? unreachable(error) }
  }
  if (!actionsSupported(scope.schemaVersion)) {
    return {
      ok: false,
      resolved: known,
      failure: {
        status: 409,
        error: 'actions_unsupported_schema',
        message: actionsUnsupportedMessage(scope.schemaVersion),
      },
    }
  }
  if (!scope.found) {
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
  if (scope.truncated) {
    return {
      ok: false,
      resolved: known,
      failure: {
        status: 422,
        error: 'too_many',
        message: `Canceling its children would affect more than ${scopeCap.toLocaleString('en-US')} workflows, which is more than one action may change.`,
      },
    }
  }
  if (!cancelableStatuses.has(scope.workflow.status)) {
    return {
      ok: false,
      resolved: known,
      failure: {
        status: 409,
        error: 'not_applicable',
        message: `This workflow is ${scope.workflow.status}, so it cannot be canceled.`,
      },
    }
  }
  const affectedIds = [
    scope.workflow.id,
    ...scope.descendants.filter((w) => !sdkLeavesAlone.has(w.status)).map((w) => w.id),
  ]
  return {
    ok: true,
    value: {
      ...known,
      writeUrl: target.writeUrl,
      schemaVersion: scope.schemaVersion,
      workflowId,
      status: scope.workflow.status,
      affectedIds,
      scope: scopeOf(target.connectionId, affectedIds),
    },
  }
}

export async function signedIn(deps: ConnectionDeps, request: Request): Promise<Principal> {
  const principal = await principalOf(deps, request)
  if (principal === null) {
    throw new Error('the gate let an unauthenticated request reach an action')
  }
  return principal
}

export async function cancelScopeEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: Seams = realSeams,
): Promise<Response> {
  const principal = await signedIn(deps, request)
  const params = new URL(request.url).searchParams
  let workflowId: string
  try {
    workflowId = validWorkflowId(params.get('id'))
  } catch (error) {
    if (error instanceof BadRequest) {
      return failureResponse({ status: 400, error: 'bad_request', message: error.message })
    }
    throw error
  }
  const includeChildren = params.get('children') === '1'
  const resolution = await resolve(deps, principal, workflowId, includeChildren, seams)
  if (!resolution.ok) {
    return failureResponse(resolution.failure)
  }
  const view: CancelScopeView = {
    workflowId,
    status: resolution.value.status,
    includesChildren: includeChildren,
    affected: resolution.value.affectedIds.length,
    scope: resolution.value.scope,
  }
  return json(200, view)
}

type Parsed = {
  workflowId: string
  cancelChildren: boolean
  expectedCount: number
  expectedScope: string
}

function parseBody(body: unknown): Parsed {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequest('the request body must be a JSON object')
  }
  const fields = body as Record<string, unknown>
  const workflowId = validWorkflowId(fields.id)
  if (fields.cancelChildren !== undefined && typeof fields.cancelChildren !== 'boolean') {
    throw new BadRequest('cancelChildren must be true or false')
  }
  const expected = fields.expectedCount
  if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1) {
    throw new BadRequest('expectedCount must be the whole number of workflows the person confirmed')
  }
  const scope = fields.scope
  if (typeof scope !== 'string' || scope === '' || scope.length > maxScopeLength) {
    throw new BadRequest('scope must be the scope value the confirmation showed')
  }
  return {
    workflowId,
    cancelChildren: fields.cancelChildren === true,
    expectedCount: expected,
    expectedScope: scope,
  }
}

export async function requestBody(request: Request): Promise<unknown> {
  try {
    return await readJsonBody(request)
  } catch (error) {
    if (error instanceof InvalidJsonBodyError) {
      throw new BadRequest('the request body must be JSON')
    }
    throw error
  }
}

export async function cancelEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: Seams = realSeams,
): Promise<Response> {
  const principal = await signedIn(deps, request)
  const entry: AuditEntry = {
    actor: principal.username,
    actorId: principal.userId,
    actorRole: principal.role,
    action: 'cancel',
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

  let parsed: Parsed
  try {
    parsed = parseBody(await requestBody(request))
  } catch (error) {
    if (error instanceof BadRequest) {
      return refuse({ status: 400, error: 'bad_request', message: error.message }, {})
    }
    throw error
  }
  const parameters: Record<string, AuditParameterValue> = {
    cancelChildren: parsed.cancelChildren,
    expectedCount: parsed.expectedCount,
    scope: parsed.expectedScope,
  }
  const base = { targetIds: [parsed.workflowId], parameters }

  const resolution = await resolve(deps, principal, parsed.workflowId, parsed.cancelChildren, seams)
  if (!resolution.ok) {
    const { connectionId = null, connectionName = null } = resolution.resolved
    return refuse(resolution.failure, { ...base, connectionId, connectionName })
  }
  const { value } = resolution
  const context = {
    connectionId: value.connectionId,
    connectionName: value.connectionName,
    targetIds: value.affectedIds,
    parameters: { ...parameters, affected: value.affectedIds.length },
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
  if (parsed.expectedScope !== value.scope || parsed.expectedCount !== value.affectedIds.length) {
    return refuse(
      {
        status: 409,
        error: 'count_changed',
        message: `The confirmation was for ${parsed.expectedCount} ${parsed.expectedCount === 1 ? 'workflow' : 'workflows'}, but canceling now affects ${value.affectedIds.length}. Nothing was canceled; review the new count and confirm again.`,
      },
      context,
      { affected: value.affectedIds.length, scope: value.scope },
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
      { workflowId: parsed.workflowId, cancelChildren: parsed.cancelChildren },
      {
        deadlineMs: deps.actionTimeoutMs,
        statementTimeoutMs: deps.statementTimeoutMs,
        schemaVersion: value.schemaVersion,
      },
    )
  } catch (error) {
    const message = describeActionFailure(error)
    console.error('a cancel through the DBOS client failed', message)
    return finish(isInDoubt(error) ? 'attempted' : 'failed', message, () =>
      failureResponse({ status: 502, error: 'action_failed', message }),
    )
  }
  const done: CancelOutcome = {
    outcome: 'succeeded',
    action: 'cancel',
    workflowId: parsed.workflowId,
    affected: value.affectedIds.length,
  }
  return finish('succeeded', null, () => json(200, done))
}

import { type Principal, principalFor } from '../auth/gate'
import { activeWriteTarget, type ConnectionDeps } from '../connections/endpoints'
import { readDeleteScope, readExistingWorkflows } from '../dbos/read'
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
  scopeCap,
  scopeOf,
  validWorkflowId,
} from './cancel'
import { deleteThroughClient } from './client'
import { connectionChanged, connectionOfScope } from './connectionCheck'
import {
  describeActionFailure,
  type Failure,
  isInDoubt,
  readFailureOf,
  unreachable,
} from './errors'

const maxScopeLength = 100

export type DeleteScopeView = {
  workflowId: string
  status: string
  includesChildren: boolean
  affected: number
  scope: string
}

export type DeleteOutcome = {
  outcome: 'succeeded'
  action: 'delete'
  workflowId: string
  affected: number
  note: string | null
}

type Resolved = {
  connectionId: string
  connectionName: string
  readUrl: string
  writeUrl: string | null
  schemaVersion: number
  workflowId: string
  status: string
  affectedIds: string[]
  scope: string
}

export type DeleteSeams = {
  perform: typeof deleteThroughClient
  target: typeof activeWriteTarget
}

const realSeams: DeleteSeams = { perform: deleteThroughClient, target: activeWriteTarget }

type Resolution =
  | { ok: true; value: Resolved }
  | { ok: false; failure: Failure; resolved: Partial<Resolved> }

async function resolve(
  deps: ConnectionDeps,
  principal: Principal,
  workflowId: string,
  includeChildren: boolean,
  seams: DeleteSeams,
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
  let found: Awaited<ReturnType<typeof readDeleteScope>>
  try {
    found = await readDeleteScope(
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
  if (found.truncated) {
    return {
      ok: false,
      resolved: known,
      failure: {
        status: 422,
        error: 'too_many',
        message: found.tooDeep
          ? 'Its children are nested more than 1,000 levels deep, which is more than one action may change.'
          : `Deleting its children would affect more than ${scopeCap.toLocaleString('en-US')} child workflows, which is more than one action may change.`,
      },
    }
  }
  const refusal = stateRefusal('delete', found.workflow.status)
  if (refusal !== null) {
    return {
      ok: false,
      resolved: known,
      failure: { status: 409, error: 'not_applicable', message: refusal },
    }
  }
  if (found.parent !== null && stateRefusal('delete', found.parent.status) !== null) {
    return {
      ok: false,
      resolved: known,
      failure: {
        status: 409,
        error: 'not_applicable',
        message: `Its parent workflow is ${found.parent.status}, so it may still wait for the result of this one. Cancel or finish the parent first.`,
      },
    }
  }
  if (found.descendants.some((w) => stateRefusal('delete', w.status) !== null)) {
    return {
      ok: false,
      resolved: known,
      failure: {
        status: 409,
        error: 'not_applicable',
        message:
          'Some of its child workflows are not finished, so the children cannot be deleted. Cancel them first, or delete this workflow without its children.',
      },
    }
  }
  const affectedIds = [found.workflow.id, ...found.descendants.map((w) => w.id)]
  return {
    ok: true,
    value: {
      ...known,
      readUrl: target.readUrl,
      writeUrl: target.writeUrl,
      schemaVersion: found.schemaVersion,
      workflowId,
      status: found.workflow.status,
      affectedIds,
      scope: scopeOf(target.connectionId, [
        found.workflow.id,
        found.workflow.status,
        found.workflow.updatedAt,
        ...(found.parent === null ? [] : [`parent:${found.parent.id}:${found.parent.status}`]),
        ...found.descendants.map((w) => `${w.id}:${w.status}`),
      ]),
    },
  }
}

export async function deleteScopeEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: DeleteSeams = realSeams,
): Promise<Response> {
  const principal = await principalFor(deps, request)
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
  const view: DeleteScopeView = {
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
  deleteChildren: boolean
  expectedCount: number
  expectedScope: string
}

function parseBody(body: unknown): Parsed {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequest('the request body must be a JSON object')
  }
  const fields = body as Record<string, unknown>
  const workflowId = validWorkflowId(fields.id)
  if (fields.deleteChildren !== undefined && typeof fields.deleteChildren !== 'boolean') {
    throw new BadRequest('deleteChildren must be true or false')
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
    deleteChildren: fields.deleteChildren === true,
    expectedCount: expected,
    expectedScope: scope,
  }
}

export async function deleteEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: DeleteSeams = realSeams,
): Promise<Response> {
  const principal = await principalFor(deps, request)
  const entry: AuditEntry = {
    actor: principal.username,
    actorId: principal.userId,
    actorRole: principal.role,
    action: 'delete',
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
    deleteChildren: parsed.deleteChildren,
    expectedCount: parsed.expectedCount,
    scope: parsed.expectedScope,
  }
  const base = { targetIds: [parsed.workflowId], parameters }

  const resolution = await resolve(deps, principal, parsed.workflowId, parsed.deleteChildren, seams)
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
        message: `The confirmation was for ${parsed.expectedCount} ${parsed.expectedCount === 1 ? 'workflow' : 'workflows'}, but deleting now affects ${value.affectedIds.length}. Nothing was deleted; review the new count and confirm again.`,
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
      { workflowId: parsed.workflowId, deleteChildren: parsed.deleteChildren },
      {
        deadlineMs: deps.actionTimeoutMs,
        statementTimeoutMs: deps.statementTimeoutMs,
        schemaVersion: value.schemaVersion,
      },
    )
  } catch (error) {
    const message = describeActionFailure(error)
    console.error('a delete through the DBOS client failed', message)
    return finish(isInDoubt(error) ? 'attempted' : 'failed', message, () =>
      failureResponse({ status: 502, error: 'action_failed', message }),
    )
  }
  let note: string | null = null
  try {
    const remaining = await readExistingWorkflows(value.readUrl, value.affectedIds, {
      statementTimeoutMs: deps.statementTimeoutMs,
      poolSize: deps.poolSize,
    })
    if (remaining.length > 0) {
      const message = `The deletion ran, but ${remaining.length} of the ${value.affectedIds.length} workflows are still in the DBOS database. The cause is not known; check them before trying again.`
      console.error('deleted workflows were still found after the delete', remaining.length)
      return finish('failed', message, () =>
        failureResponse({ status: 502, error: 'action_failed', message }),
      )
    }
  } catch (error) {
    note = `The workflows could not be read back to confirm that they are gone: ${describeActionFailure(error)}`
  }
  const done: DeleteOutcome = {
    outcome: 'succeeded',
    action: 'delete',
    workflowId: parsed.workflowId,
    affected: value.affectedIds.length,
    note,
  }
  return finish('succeeded', note, () => json(200, done))
}

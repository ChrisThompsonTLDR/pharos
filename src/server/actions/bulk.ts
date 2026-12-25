import { type Principal, principalFor } from '../auth/gate'
import { hasRole } from '../auth/policy'
import { activeWriteTarget, type ConnectionDeps } from '../connections/endpoints'
import { type BulkTarget, readBulkTargets } from '../dbos/read'
import {
  BulkFilterError,
  type FilterResolver,
  type FilterWindow,
  resolveFilterSelection,
} from '../workflows/bulkFilter'
import { type AuditEntry, type AuditOutcome, recordAudit, recordOutcome } from './audit'
import {
  actionLabel,
  actionRole,
  actionsSupported,
  actionsUnsupportedMessage,
} from './availability'
import {
  type BulkAction,
  type BulkItem,
  type BulkRegistry,
  type BulkRun,
  type BulkRunView,
  bulkActionOf,
  bulkConfirmations,
  bulkRegistry,
  type Confirmation,
  type ConfirmationStore,
  destructiveBulkActions,
  listedLimit,
  previewLimit,
  type ReasonedItem,
  viewOf,
} from './bulkRuns'
import {
  changedReason,
  noneApplicableMessage,
  parseSelection,
  planBulk,
  type Selection,
  SelectionTooLarge,
  scopeOfPlan,
} from './bulkSelection'
import { BadRequest, failureResponse, json, requestBody } from './cancel'
import {
  type BulkBatchRequest,
  type BulkItemResult,
  batchDeadlineMs,
  bulkThroughClient,
} from './client'
import {
  ClientDeadlineError,
  describeActionFailure,
  type Failure,
  readFailureOf,
  SchemaVersionRefusal,
  unreachable,
} from './errors'

export const bulkBatchSize = 100

export type BulkSeams = {
  target: typeof activeWriteTarget
  readTargets: typeof readBulkTargets
  resolveFilter: FilterResolver
  perform: typeof bulkThroughClient
  registry: BulkRegistry
  confirmations: ConfirmationStore
  batchSize: number
  now: () => number
  newId: () => string
  launch: (work: () => Promise<void>) => void
}

export const realBulkSeams: BulkSeams = {
  target: activeWriteTarget,
  readTargets: readBulkTargets,
  resolveFilter: resolveFilterSelection,
  perform: bulkThroughClient,
  registry: bulkRegistry,
  confirmations: bulkConfirmations,
  batchSize: bulkBatchSize,
  now: () => Date.now(),
  newId: () => crypto.randomUUID(),
  launch: (work) => {
    void work()
  },
}

export type BulkScopeView = {
  token: string
  action: BulkAction
  selection: 'ids' | 'filter'
  selected: number
  applicable: number
  skipped: number
  skippedReasons: { reason: string; count: number }[]
  skippedPreview: ReasonedItem[]
  scope: string
  cap: number
  typedCountRequired: boolean
  expiresAtMs: number
  window: FilterWindow | null
}

export type BulkStartView = { run: BulkRunView }

type Resolved = {
  connectionId: string
  connectionName: string
  readUrl: string
  writeUrl: string | null
}

function baseEntry(principal: Principal, action: BulkAction): AuditEntry {
  return {
    actor: principal.username,
    actorId: principal.userId,
    actorRole: principal.role,
    action: `bulk-${action}`,
    connectionId: null,
    connectionName: null,
    targetIds: [],
    parameters: {},
    outcome: 'refused',
    message: null,
  }
}

function actorKeyOf(principal: Principal): string {
  return principal.userId ?? `name:${principal.username}`
}

function refuser(deps: ConnectionDeps, entry: AuditEntry) {
  return async (
    failure: Failure,
    changes: Partial<AuditEntry> = {},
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
      console.error('the audit entry of a refused bulk action could not be written', error)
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
}

function listOf(items: readonly ReasonedItem[]): { reason: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const item of items) {
    counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1)
  }
  return [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count)
}

async function resolveTarget(
  deps: ConnectionDeps,
  principal: Principal,
  seams: BulkSeams,
): Promise<{ ok: true; value: Resolved } | { ok: false; failure: Failure }> {
  const target = await seams.target(deps, principal)
  if (target.state === 'none') {
    return {
      ok: false,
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
      failure: { status: 409, error: 'connection_unusable', message: target.message },
    }
  }
  return {
    ok: true,
    value: {
      connectionId: target.connectionId,
      connectionName: target.connection,
      readUrl: target.readUrl,
      writeUrl: target.writeUrl,
    },
  }
}

type Matched =
  | {
      ok: true
      schemaVersion: number
      requestedIds: string[]
      targets: BulkTarget[]
      window: FilterWindow | null
    }
  | { ok: false; failure: Failure }

async function matchSelection(
  deps: ConnectionDeps,
  resolved: Resolved,
  selection: Selection,
  asOfMs: number,
  seams: BulkSeams,
): Promise<Matched> {
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  try {
    if (selection.kind === 'ids') {
      const read = await seams.readTargets(resolved.readUrl, selection.ids, settings)
      return schemaChecked(read.schemaVersion, {
        ok: true,
        schemaVersion: read.schemaVersion,
        requestedIds: selection.ids,
        targets: read.targets,
        window: null,
      })
    }
    const found = await seams.resolveFilter(deps, resolved.readUrl, selection.query, asOfMs)
    if (found.overCap) {
      return { ok: false, failure: tooMany(null, deps.bulkCap) }
    }
    return schemaChecked(found.schemaVersion, {
      ok: true,
      schemaVersion: found.schemaVersion,
      requestedIds: found.targets.map((target) => target.id),
      targets: found.targets,
      window: found.window,
    })
  } catch (error) {
    if (error instanceof BadRequest || error instanceof BulkFilterError) {
      return { ok: false, failure: { status: 400, error: 'bad_request', message: error.message } }
    }
    const reported = readFailureOf(error)
    if (reported === null) {
      console.error('the selection could not be read before a bulk action', error)
    }
    return { ok: false, failure: reported ?? unreachable(error) }
  }
}

function schemaChecked(schemaVersion: number, matched: Matched): Matched {
  if (!actionsSupported(schemaVersion)) {
    return {
      ok: false,
      failure: {
        status: 409,
        error: 'actions_unsupported_schema',
        message: actionsUnsupportedMessage(schemaVersion),
      },
    }
  }
  return matched
}

function tooMany(count: number | null, cap: number): Failure {
  return { status: 422, error: 'too_many', message: new SelectionTooLarge(count, cap).message }
}

function actionFromRoute(value: string): BulkAction | Response {
  const action = bulkActionOf(value)
  if (action === null) {
    return json(404, { error: 'not_found', message: 'This bulk action does not exist.' })
  }
  return action
}

function roleFailure(principal: Principal, action: BulkAction): Failure | null {
  const required = actionRole(action)
  if (hasRole(principal.role, required)) {
    return null
  }
  return {
    status: 403,
    error: 'forbidden',
    message: `Bulk ${action} needs the ${required} role; you are signed in as ${principal.role}.`,
  }
}

export async function bulkScopeEndpoint(
  deps: ConnectionDeps,
  request: Request,
  actionName: string,
  seams: BulkSeams = realBulkSeams,
): Promise<Response> {
  const action = actionFromRoute(actionName)
  if (action instanceof Response) {
    return action
  }
  const principal = await principalFor(deps, request)
  const refuse = refuser(deps, baseEntry(principal, action))
  const forbidden = roleFailure(principal, action)
  if (forbidden !== null) {
    return refuse(forbidden)
  }
  let selection: Selection
  try {
    const body = await requestBody(request)
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new BadRequest('the request body must be a JSON object')
    }
    selection = parseSelection((body as Record<string, unknown>).selection, deps.bulkCap)
  } catch (error) {
    if (error instanceof BadRequest) {
      return refuse({ status: 400, error: 'bad_request', message: error.message })
    }
    if (error instanceof SelectionTooLarge) {
      return refuse({ status: 422, error: 'too_many', message: error.message })
    }
    throw error
  }
  const resolution = await resolveTarget(deps, principal, seams)
  if (!resolution.ok) {
    return refuse(resolution.failure)
  }
  const resolved = resolution.value
  const known = { connectionId: resolved.connectionId, connectionName: resolved.connectionName }
  const asOfMs = seams.now()
  const matched = await matchSelection(deps, resolved, selection, asOfMs, seams)
  if (!matched.ok) {
    return refuse(matched.failure, known)
  }
  const plan = planBulk(action, matched.requestedIds, matched.targets)
  if (plan.applicable.length === 0) {
    return refuse(
      {
        status: 409,
        error: 'not_applicable',
        message: noneApplicableMessage(action, matched.requestedIds.length),
      },
      known,
    )
  }
  const token = seams.newId()
  const scope = scopeOfPlan(action, plan.applicable)
  const createdAtMs = seams.now()
  const confirmation: Confirmation = {
    token,
    action,
    actorKey: actorKeyOf(principal),
    createdAtMs,
    asOfMs,
    connectionId: resolved.connectionId,
    schemaVersion: matched.schemaVersion,
    selection:
      selection.kind === 'ids' ? { kind: 'ids' } : { kind: 'filter', query: selection.query },
    selectedIds: new Set(matched.requestedIds),
    applicable: plan.applicable,
    skipped: plan.skipped,
    scope,
  }
  seams.confirmations.add(confirmation)
  const view: BulkScopeView = {
    token,
    action,
    selection: selection.kind,
    selected: matched.requestedIds.length,
    applicable: plan.applicable.length,
    skipped: plan.skipped.length,
    skippedReasons: listOf(plan.skipped),
    skippedPreview: plan.skipped.slice(0, previewLimit),
    scope,
    cap: deps.bulkCap,
    typedCountRequired: destructiveBulkActions.has(action),
    expiresAtMs: createdAtMs + 900_000,
    window: matched.window,
  }
  return json(200, view)
}

type StartBody = { token: string; typedCount: number | null }

function parseStart(body: unknown): StartBody {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequest('the request body must be a JSON object')
  }
  const fields = body as Record<string, unknown>
  if (typeof fields.token !== 'string' || fields.token === '' || fields.token.length > 128) {
    throw new BadRequest('token must be the confirmation the screen showed')
  }
  const typed = fields.typedCount
  if (typed !== undefined && (typeof typed !== 'number' || !Number.isInteger(typed))) {
    throw new BadRequest('typedCount must be the whole number that was typed')
  }
  return { token: fields.token, typedCount: typed === undefined ? null : typed }
}

type RunContext = {
  deps: ConnectionDeps
  seams: BulkSeams
  run: BulkRun
  action: BulkAction
  entry: AuditEntry
  summaryId: string
  readUrl: string
  writeUrl: string
  schemaVersion: number
  applicable: BulkItem[]
  skipped: ReasonedItem[]
  written: Set<string>
}

class RunStopped extends Error {}

function detailEntry(
  context: RunContext,
  id: string,
  outcome: Extract<AuditOutcome, 'succeeded' | 'failed' | 'skipped' | 'attempted'>,
  message: string | null,
): AuditEntry {
  return {
    ...context.entry,
    action: context.action,
    targetIds: [id],
    parameters: { runId: context.run.id },
    outcome,
    message,
    parentEntryId: context.summaryId,
  }
}

async function writeDetails(context: RunContext, entries: readonly AuditEntry[]): Promise<void> {
  for (const entry of entries) {
    const id = entry.targetIds[0] as string
    if (context.written.has(id)) {
      continue
    }
    try {
      await recordOutcome(context.deps.pool, entry)
    } catch (error) {
      console.error('the audit entries of a bulk run could not be written', error)
      throw new RunStopped(
        `The audit entries of this run could not be written, so the run stopped: ${describeActionFailure(error)}`,
      )
    }
    context.written.add(id)
  }
}

function addListed(items: ReasonedItem[], item: ReasonedItem): void {
  if (items.length < listedLimit) {
    items.push(item)
  }
}

type FinalState = Exclude<BulkRun['state'], 'running' | 'audit_failed'>

function finalWords(final: FinalState, run: BulkRun): string {
  if (final === 'completed') {
    return run.stoppedBy === null
      ? 'finished'
      : `finished; the stop requested by ${run.stoppedBy} came too late`
  }
  return final === 'canceled'
    ? `stopped by ${run.stoppedBy}`
    : `stopped on a problem: ${run.message}`
}

async function runBatch(context: RunContext, batch: BulkItem[]): Promise<void> {
  const { deps, seams, run, action } = context
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  const wasStatus = new Map(batch.map((item) => [item.id, item.status]))
  run.inFlight = batch.map((item) => item.id)
  const results = new Map<string, BulkItemResult>()
  let open = true
  let stopped: unknown = null
  const request: BulkBatchRequest = {
    action,
    workflowIds: run.inFlight,
    shouldStop: () => run.stoppedBy !== null,
    verify: async (ids) => {
      const current = await seams.readTargets(context.readUrl, ids, settings)
      if (current.schemaVersion !== context.schemaVersion) {
        throw new SchemaVersionRefusal(
          `These workflows were confirmed at DBOS schema ${context.schemaVersion}, and the database is now at ${current.schemaVersion}. Confirm the remaining ones again.`,
        )
      }
      const byId = new Map(current.targets.map((target) => [target.id, target]))
      return ids.map((id) => changedReason(action, wasStatus.get(id) as string, byId.get(id)))
    },
  }
  try {
    await seams.perform(
      context.writeUrl,
      request,
      {
        deadlineMs: batchDeadlineMs(deps.actionTimeoutMs, batch.length),
        statementTimeoutMs: deps.statementTimeoutMs,
        schemaVersion: context.schemaVersion,
      },
      (id, result) => {
        if (!open) {
          return false
        }
        results.set(id, result)
        return true
      },
    )
  } catch (error) {
    stopped = error
  }
  open = false
  const entries: AuditEntry[] = []
  let processed = 0
  for (const item of batch) {
    const result = results.get(item.id)
    if (result === undefined) {
      break
    }
    processed += 1
    if (result.kind === 'done') {
      run.succeeded += 1
      entries.push(detailEntry(context, item.id, 'succeeded', null))
    } else if (result.kind === 'skipped') {
      run.skipped += 1
      addListed(run.skippedItems, { id: item.id, reason: result.reason })
      entries.push(detailEntry(context, item.id, 'skipped', result.reason))
    } else {
      const reason = describeActionFailure(result.error)
      run.failed += 1
      addListed(run.failures, { id: item.id, reason })
      entries.push(detailEntry(context, item.id, 'failed', reason))
    }
  }
  const deadline = stopped instanceof ClientDeadlineError ? stopped : null
  const inDoubt = deadline?.inFlight == null ? undefined : batch[processed]
  if (deadline !== null && inDoubt !== undefined && inDoubt.id !== deadline.inFlight) {
    throw new Error('the workflow being changed at the deadline is not the next unreported one')
  }
  if (deadline !== null && inDoubt === undefined && processed === batch.length) {
    run.message = `${run.message === null ? '' : `${run.message} `}The DBOS client was slow to close after a batch whose calls had all finished.`
    stopped = null
  }
  if (inDoubt !== undefined) {
    const reason = describeActionFailure(deadline)
    processed += 1
    run.unknown += 1
    addListed(run.unknownItems, { id: inDoubt.id, reason })
    entries.push(detailEntry(context, inDoubt.id, 'attempted', reason))
  }
  run.processed += processed
  run.inFlight = []
  await writeDetails(context, entries)
  if (stopped !== null) {
    throw new RunStopped(
      inDoubt !== undefined
        ? `${describeActionFailure(stopped)} The outcome of ${inDoubt.id} is unknown, the workflows after it in its batch were not attempted, and the run stopped.`
        : deadline !== null
          ? `${describeActionFailure(stopped)} No workflow is in doubt; the rest of the batch was not attempted, and the run stopped.`
          : `The batch could not continue, so the run stopped: ${describeActionFailure(stopped)}`,
    )
  }
}

async function writeClosing(context: RunContext, final: FinalState): Promise<void> {
  const { run, deps } = context
  const clean = final !== 'stopped' && run.failed === 0 && run.unknown === 0
  await recordOutcome(deps.pool, {
    ...context.entry,
    action: `bulk-${context.action}-finished`,
    parameters: {
      runId: run.id,
      summaryEntry: context.summaryId,
      state: final,
      succeeded: run.succeeded,
      failed: run.failed,
      skipped: run.skipped,
      unknown: run.unknown,
      notRun: run.total - run.processed,
    },
    outcome: clean ? 'succeeded' : 'failed',
    message: `Run ${run.id} ${finalWords(final, run)}`,
  })
}

function appended(message: string | null, text: string): string {
  return message === null ? text : `${message} ${text}`
}

async function execute(context: RunContext): Promise<void> {
  const { run, seams, applicable } = context
  let final: FinalState
  try {
    await writeDetails(
      context,
      context.skipped.map((item) => detailEntry(context, item.id, 'skipped', item.reason)),
    )
    for (let at = 0; at < applicable.length; at += seams.batchSize) {
      if (run.stoppedBy !== null) {
        break
      }
      await runBatch(context, applicable.slice(at, at + seams.batchSize))
    }
    final = run.stoppedBy !== null && run.processed < run.total ? 'canceled' : 'completed'
  } catch (error) {
    if (!(error instanceof RunStopped)) {
      console.error('a bulk run ended unexpectedly', error)
    }
    final = 'stopped'
    run.message = error instanceof RunStopped ? error.message : describeActionFailure(error)
  }
  run.inFlight = []
  let auditFailure: string | null = null
  if (final !== 'completed' && run.processed < run.total) {
    const why =
      final === 'canceled'
        ? `The run was stopped by ${run.stoppedBy} before this workflow was attempted.`
        : `The run stopped before this workflow was attempted: ${run.message}`
    const rest = applicable.slice(run.processed)
    try {
      await writeDetails(
        context,
        rest.map((item) => detailEntry(context, item.id, 'skipped', why)),
      )
    } catch (error) {
      console.error(
        'the audit entries of the workflows that did not run could not be written',
        error,
      )
      auditFailure = `The audit entries of the ${rest.length} workflows that did not run could not be written: ${describeActionFailure(error)}.`
    }
  }
  try {
    await writeClosing(context, final)
  } catch (error) {
    console.error('the closing audit entry of a bulk run could not be written', error)
    auditFailure = appended(
      auditFailure,
      `The closing audit entry of this run could not be written: ${describeActionFailure(error)}.`,
    )
  }
  run.finishedAtMs = seams.now()
  if (auditFailure === null) {
    run.state = final
  } else {
    run.message = appended(run.message, auditFailure)
    run.state = 'audit_failed'
  }
}

export async function bulkStartEndpoint(
  deps: ConnectionDeps,
  request: Request,
  actionName: string,
  seams: BulkSeams = realBulkSeams,
): Promise<Response> {
  const action = actionFromRoute(actionName)
  if (action instanceof Response) {
    return action
  }
  const principal = await principalFor(deps, request)
  const entry = baseEntry(principal, action)
  const refuse = refuser(deps, entry)
  const forbidden = roleFailure(principal, action)
  if (forbidden !== null) {
    return refuse(forbidden)
  }
  let parsed: StartBody
  try {
    parsed = parseStart(await requestBody(request))
  } catch (error) {
    if (error instanceof BadRequest) {
      return refuse({ status: 400, error: 'bad_request', message: error.message })
    }
    throw error
  }
  const confirmation = seams.confirmations.get(parsed.token, seams.now())
  if (
    confirmation === undefined ||
    confirmation.action !== action ||
    confirmation.actorKey !== actorKeyOf(principal)
  ) {
    return refuse({
      status: 409,
      error: 'confirmation_unknown',
      message:
        'This confirmation is no longer valid: it expired, was already used, or belongs to another person. Nothing was changed; select the workflows and confirm again.',
    })
  }
  const confirmed = confirmation.applicable.length
  if (destructiveBulkActions.has(action) && parsed.typedCount !== confirmed) {
    return refuse({
      status: 400,
      error: 'bad_request',
      message: `Confirming a bulk ${action} needs the number of affected workflows typed exactly: ${confirmed.toLocaleString('en-US')}. Nothing was changed.`,
    })
  }
  seams.confirmations.release(parsed.token)
  const refuseKeeping = (
    failure: Failure,
    changes: Partial<AuditEntry> = {},
    extra: Record<string, unknown> = {},
  ): Promise<Response> => {
    seams.confirmations.add(confirmation)
    return refuse(failure, changes, extra)
  }
  const resolution = await resolveTarget(deps, principal, seams)
  if (!resolution.ok) {
    return refuseKeeping(resolution.failure)
  }
  const resolved = resolution.value
  const known = { connectionId: resolved.connectionId, connectionName: resolved.connectionName }
  if (resolved.connectionId !== confirmation.connectionId) {
    return refuseKeeping(
      {
        status: 409,
        error: 'confirmation_unknown',
        message:
          'The active connection changed since the confirmation. Nothing was changed; select the workflows and confirm again.',
      },
      known,
    )
  }
  if (resolved.writeUrl === null) {
    return refuseKeeping(
      {
        status: 409,
        error: 'no_write_credential',
        message:
          'This connection has no write credential, so it cannot change workflows. Add a write URL to the connection first.',
      },
      known,
    )
  }
  let applicable = confirmation.applicable
  const skipped = [...confirmation.skipped]
  let matchedSince = 0
  if (confirmation.selection.kind === 'filter') {
    const again = await matchSelection(
      deps,
      resolved,
      { kind: 'filter', query: confirmation.selection.query },
      confirmation.asOfMs,
      seams,
    )
    if (!again.ok) {
      return refuseKeeping(again.failure, known)
    }
    const stillMatching = new Set(again.requestedIds)
    matchedSince = again.requestedIds.filter((id) => !confirmation.selectedIds.has(id)).length
    const kept: BulkItem[] = []
    for (const item of applicable) {
      if (stillMatching.has(item.id)) {
        kept.push(item)
      } else {
        skipped.push({
          id: item.id,
          reason:
            'It matched the filter at confirmation, but its state changed since and it no longer matches.',
        })
      }
    }
    applicable = kept
  }
  const skippedAtStart = skipped.length - confirmation.skipped.length
  if (applicable.length === 0) {
    return refuseKeeping(
      {
        status: 409,
        error: 'not_applicable',
        message: `None of the ${confirmed.toLocaleString('en-US')} confirmed workflows can still be changed: their state changed since the confirmation. Nothing was changed.`,
      },
      known,
    )
  }
  const running = seams.registry.active()
  if (running !== undefined) {
    return refuseKeeping(
      {
        status: 409,
        error: 'run_active',
        message: `A bulk ${running.action} is already running (started by ${running.actor}). Wait for it to finish or stop it first.`,
      },
      known,
      { runId: running.id },
    )
  }
  const runId = seams.newId()
  let markDone: () => void = () => undefined
  const run: BulkRun = {
    id: runId,
    action,
    state: 'running',
    actor: principal.username,
    actorKey: actorKeyOf(principal),
    startedAtMs: seams.now(),
    finishedAtMs: null,
    selected: confirmation.selectedIds.size,
    total: applicable.length,
    succeeded: 0,
    failed: 0,
    skipped: skipped.length,
    unknown: 0,
    processed: 0,
    batchSize: seams.batchSize,
    inFlight: [],
    stoppedBy: null,
    message: null,
    failures: [],
    skippedItems: skipped.slice(0, listedLimit),
    unknownItems: [],
    done: new Promise<void>((resolve) => {
      markDone = resolve
    }),
  }
  seams.registry.add(run)
  let summaryId: string
  try {
    summaryId = await recordAudit(deps.pool, {
      ...entry,
      ...known,
      parameters: {
        runId,
        selection: confirmation.selection.kind,
        filter: confirmation.selection.kind === 'filter' ? confirmation.selection.query : null,
        selected: confirmation.selectedIds.size,
        confirmed,
        applicable: applicable.length,
        skippedAtConfirmation: confirmation.skipped.length,
        skippedAtStart,
        matchedSince,
        scope: confirmation.scope,
        batchSize: seams.batchSize,
        typedCount: parsed.typedCount,
      },
      targetIds: applicable.map((item) => item.id),
      outcome: 'attempted',
      message: `Run ${runId}, recorded before the DBOS client runs; every workflow listed here gets its own detail entry once it has an outcome`,
    })
  } catch (error) {
    seams.registry.remove(runId)
    seams.confirmations.add(confirmation)
    console.error('the audit entry of a bulk attempt could not be written', error)
    return failureResponse(
      {
        status: 500,
        error: 'audit_failed',
        message: `The action was not started because its audit entry could not be written: ${describeActionFailure(error)}. Nothing was changed.`,
      },
      { outcome: 'not_started' },
    )
  }
  const full: RunContext = {
    deps,
    seams,
    run,
    action,
    entry: { ...entry, ...known },
    summaryId,
    readUrl: resolved.readUrl,
    writeUrl: resolved.writeUrl,
    schemaVersion: confirmation.schemaVersion,
    applicable,
    skipped,
    written: new Set(),
  }
  seams.launch(() => execute(full).finally(markDone))
  const started: BulkStartView = { run: viewOf(run) }
  return json(202, started)
}

export async function bulkRunEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: BulkSeams = realBulkSeams,
): Promise<Response> {
  await principalFor(deps, request)
  const id = new URL(request.url).searchParams.get('id')
  const run = id === null ? undefined : seams.registry.get(id)
  if (run === undefined) {
    return failureResponse({
      status: 404,
      error: 'run_unknown',
      message:
        'This run is not known to the server. The server may have restarted while it ran: a run does not survive a restart, and its display is gone. The audit log still has it: an admin finds the summary entry (action bulk-cancel, bulk-resume or bulk-delete) whose message names this run id. Its target ids are every workflow the run was to change, and its detail entries show the ones with a recorded outcome. A workflow without a detail entry has no recorded outcome, so check its state. A run that ended normally also has a closing entry; one that does not was interrupted.',
    })
  }
  const view = viewOf(run)
  const known = new URL(request.url).searchParams.get('known')
  if (known === `${run.failed},${run.skipped},${run.unknown}`) {
    return json(200, {
      run: { ...view, failures: [], skippedItems: [], unknownItems: [], listsUnchanged: true },
    })
  }
  return json(200, { run: view })
}

export async function bulkStopEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: BulkSeams = realBulkSeams,
): Promise<Response> {
  const principal = await principalFor(deps, request)
  let id: string
  try {
    const body = await requestBody(request)
    const value =
      typeof body === 'object' && body !== null ? (body as Record<string, unknown>).id : undefined
    if (typeof value !== 'string' || value === '' || value.length > 128) {
      throw new BadRequest('id must be the run id')
    }
    id = value
  } catch (error) {
    if (error instanceof BadRequest) {
      return failureResponse({ status: 400, error: 'bad_request', message: error.message })
    }
    throw error
  }
  const run = seams.registry.get(id)
  if (run === undefined) {
    return failureResponse({
      status: 404,
      error: 'run_unknown',
      message: 'This run is not known to the server, so there is nothing to stop.',
    })
  }
  if (run.state !== 'running') {
    return failureResponse({
      status: 409,
      error: 'not_applicable',
      message: 'This run has already ended, so there is nothing to stop.',
    })
  }
  if (principal.role !== 'admin' && run.actorKey !== actorKeyOf(principal)) {
    return refuser(deps, { ...baseEntry(principal, run.action), action: 'bulk-stop' })(
      {
        status: 403,
        error: 'forbidden',
        message: `Only ${run.actor} or an admin can stop this run; you are signed in as ${principal.username}.`,
      },
      { parameters: { runId: run.id } },
    )
  }
  run.stoppedBy = principal.username
  try {
    await recordAudit(deps.pool, {
      ...baseEntry(principal, run.action),
      action: 'bulk-stop',
      parameters: { runId: run.id },
      outcome: 'succeeded',
      message: `${actionLabel(run.action)} run stop requested; it takes effect before the next call`,
    })
  } catch (error) {
    console.error('the audit entry of a stop request could not be written', error)
    return failureResponse(
      {
        status: 500,
        error: 'audit_failed',
        message: `The run will stop before its next call, but the stop request could not be written to the audit log: ${describeActionFailure(error)}`,
      },
      { outcome: 'succeeded' },
    )
  }
  return json(200, { run: viewOf(run) })
}

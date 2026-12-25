import { createHash } from 'node:crypto'
import { findEarlierAttempt } from '../audit/log'
import { principalFor } from '../auth/gate'
import {
  type ActiveReadTarget,
  activeReadTarget,
  activeWriteTarget,
  type ConnectionDeps,
} from '../connections/endpoints'
import {
  type ApplicationLanguages,
  readScheduleActionContext,
  type ScheduleActionContext,
  type ScheduleSummary,
} from '../dbos/read'
import type { AuditParameterValue } from './audit'
import { BadRequest, failureResponse, json } from './cancel'
import {
  type BackfillRequest,
  backfillScheduleThroughClient,
  type ClientSettings,
  countScheduleTicks,
  createScheduleThroughClient,
  cronProblem,
  deleteScheduleThroughClient,
  pauseScheduleThroughClient,
  resumeScheduleThroughClient,
  type ScheduleCreateRequest,
  type ScheduleNameRequest,
  ScheduleTickError,
  type ScheduleUpdateRequest,
  triggerScheduleThroughClient,
  updateScheduleThroughClient,
} from './client'
import {
  type ActiveConnection,
  bindScope,
  connectionChanged,
  connectionOfScope,
} from './connectionCheck'
import type { Failure } from './errors'
import { parsePortableContext } from './portable'
import {
  backfillCap,
  backfillMaxDays,
  languageOfApplication,
  languageRefusal,
  type ScheduleActionName,
  scheduleAuditAction,
  scheduleRefusal,
} from './scheduleRules'
import {
  expectedCountOf,
  objectBody,
  optionalName,
  portableBadRequest,
  readContextOrRefusal,
  requestIdOf,
  requiredName,
  requiredText,
  runStandalone,
  type StandaloneParsed,
  type StandaloneSeams,
  type StandaloneSpec,
} from './standalone'

const maxNameLength = 256
const dayMs = 24 * 60 * 60 * 1000

export type TicksView = { count: number; capped: boolean } | { problem: string }

export type ScheduleContextView = {
  schemaVersion: number
  timeZone: string
  schedule: ScheduleSummary | null
  scope: string | null
  applications: ApplicationLanguages[]
  ticks: TicksView | null
}

export type ScheduleOutcome = {
  outcome: 'succeeded'
  action: ScheduleActionName
  name: string
  affected: number
  workflowIds: string[]
}

export type NamedCommand = { requestId: string; name: string; scope: string }
export type BackfillCommand = NamedCommand & { start: Date; end: Date }
export type UpdateCommand = NamedCommand & {
  cron?: string
  timezone?: string | null
  queueName?: string | null
  automaticBackfill?: boolean
  context?: { value: unknown }
}
export type CreateCommand = {
  requestId: string
  name: string
  workflowName: string
  application: string
  cron: string
  timezone?: string
  queueName?: string
  automaticBackfill: boolean
  context: unknown
}

type ReadCommand = { name: string; application?: string; owner?: boolean }

export type ScheduleSeams = {
  pause: (writeUrl: string, call: ScheduleNameRequest, settings: ClientSettings) => Promise<void>
  resume: (writeUrl: string, call: ScheduleNameRequest, settings: ClientSettings) => Promise<void>
  delete: (writeUrl: string, call: ScheduleNameRequest, settings: ClientSettings) => Promise<void>
  trigger: (
    writeUrl: string,
    call: ScheduleNameRequest,
    settings: ClientSettings,
  ) => Promise<string>
  backfill: (writeUrl: string, call: BackfillRequest, settings: ClientSettings) => Promise<string[]>
  update: (writeUrl: string, call: ScheduleUpdateRequest, settings: ClientSettings) => Promise<void>
  create: (writeUrl: string, call: ScheduleCreateRequest, settings: ClientSettings) => Promise<void>
  writeTarget: typeof activeWriteTarget
  readTarget: (deps: ConnectionDeps, request: Request) => Promise<ActiveReadTarget>
  readContext: (
    url: string,
    settings: { statementTimeoutMs: number; poolSize: number },
    command: ReadCommand,
  ) => Promise<ScheduleActionContext>
}

const realSeams: ScheduleSeams = {
  pause: pauseScheduleThroughClient,
  resume: resumeScheduleThroughClient,
  delete: deleteScheduleThroughClient,
  trigger: triggerScheduleThroughClient,
  backfill: backfillScheduleThroughClient,
  update: updateScheduleThroughClient,
  create: createScheduleThroughClient,
  writeTarget: activeWriteTarget,
  readTarget: activeReadTarget,
  readContext: (url, settings, command) =>
    readScheduleActionContext(url, settings, {
      name: command.name === '' ? null : command.name,
      applications:
        command.application !== undefined ? 'all' : command.owner === true ? 'owner' : 'none',
    }),
}

export function scopeOfSchedule(
  connectionId: string,
  schedule: ScheduleSummary,
  digest: string | null,
): string {
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        connectionId,
        schedule.name,
        schedule.workflow,
        schedule.cron,
        schedule.status,
        schedule.queue,
        schedule.application,
        schedule.timezone,
        schedule.automaticBackfill,
        schedule.context.format,
        schedule.context.bytes,
        digest,
      ]),
    )
    .digest('hex')
  return bindScope(connectionId, hash)
}

const scopeShape = /^[1-9][0-9]{0,17}\.[0-9a-f]{64}$/

function scopeOf(fields: Record<string, unknown>): string {
  const value = fields.scope
  if (typeof value !== 'string' || !scopeShape.test(value)) {
    throw new BadRequest(
      'scope must be the value shown with the confirmation, so a schedule that changed since is not acted on',
    )
  }
  return value
}

const instantShape = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/

function instantOf(fields: Record<string, unknown>, key: string): Date {
  const value = fields[key]
  const date = typeof value === 'string' && instantShape.test(value) ? new Date(value) : null
  if (date === null || Number.isNaN(date.getTime())) {
    throw new BadRequest(
      `${key} must be a date and time with its time zone, such as 2026-01-31T03:00:00Z`,
    )
  }
  return date
}

function rangeOf(fields: Record<string, unknown>): { start: Date; end: Date } {
  const start = instantOf(fields, 'start')
  const end = instantOf(fields, 'end')
  if (end.getTime() > Date.now()) {
    throw new BadRequest(
      'end must not be in the future: DBOS would enqueue the runs still to come now, and the scheduler would then skip them when they fall due. Choose an end up to now.',
    )
  }
  if (end.getTime() <= start.getTime()) {
    throw new BadRequest('end must be after start')
  }
  if (end.getTime() - start.getTime() > backfillMaxDays * dayMs) {
    throw new BadRequest(`the range may be at most ${backfillMaxDays} days`)
  }
  return { start, end }
}

function booleanOf(fields: Record<string, unknown>, key: string): boolean | undefined {
  const value = fields[key]
  if (value !== undefined && typeof value !== 'boolean') {
    throw new BadRequest(`${key} must be true or false`)
  }
  return value
}

function nullableName(
  fields: Record<string, unknown>,
  key: string,
  max: number,
): string | null | undefined {
  return fields[key] === null ? null : optionalName(fields, key, max)
}

function badCron(cron: string | undefined, timezone: string | null | undefined): void {
  const problem = cronProblem(cron ?? null, timezone ?? null)
  if (problem !== null) {
    throw new BadRequest(`the schedule timing is not valid: ${problem}`)
  }
}

function parseNamed(body: unknown): {
  fields: Record<string, unknown>
  command: NamedCommand
  expectedCount: number
  parameters: Record<string, AuditParameterValue>
} {
  const fields = objectBody(body)
  const name = requiredName(fields, 'name', maxNameLength)
  const requestId = requestIdOf(fields)
  const scope = scopeOf(fields)
  const expectedCount = expectedCountOf(fields)
  return {
    fields,
    command: { requestId, name, scope },
    expectedCount,
    parameters: { requestId, scope, expectedCount },
  }
}

function parseNameOnly(body: unknown): StandaloneParsed<NamedCommand> {
  const { command, expectedCount, parameters } = parseNamed(body)
  return { command, expectedCount, targetIds: [command.name], parameters }
}

export function parseBackfillBody(body: unknown): StandaloneParsed<BackfillCommand> {
  const { fields, command, expectedCount, parameters } = parseNamed(body)
  const { start, end } = rangeOf(fields)
  return {
    command: { ...command, start, end },
    expectedCount,
    targetIds: [command.name],
    parameters: { ...parameters, start: start.toISOString(), end: end.toISOString() },
  }
}

export function parseUpdateBody(body: unknown): StandaloneParsed<UpdateCommand> {
  const { fields, command, expectedCount, parameters } = parseNamed(body)
  const cron = optionalName(fields, 'cron', maxNameLength)
  const timezone = nullableName(fields, 'timezone', maxNameLength)
  const queueName = nullableName(fields, 'queueName', maxNameLength)
  const automaticBackfill = booleanOf(fields, 'automaticBackfill')
  const contextText = fields.context === undefined ? undefined : requiredText(fields, 'context')
  const context =
    contextText === undefined
      ? undefined
      : { value: portableBadRequest(() => parsePortableContext(contextText)) }
  const changed: string[] = []
  const recorded: Record<string, AuditParameterValue> = {}
  if (cron !== undefined) {
    changed.push('cron')
    recorded.cron = cron
  }
  if (timezone !== undefined) {
    changed.push('timezone')
    recorded.timezone = timezone
  }
  if (queueName !== undefined) {
    changed.push('queueName')
    recorded.queueName = queueName
  }
  if (automaticBackfill !== undefined) {
    changed.push('automaticBackfill')
    recorded.automaticBackfill = automaticBackfill
  }
  if (contextText !== undefined) {
    changed.push('context')
    recorded.contextChars = contextText.length
    recorded.serialization = 'superjson'
  }
  if (changed.length === 0) {
    throw new BadRequest(
      'nothing to change: send at least one of cron, timezone, queueName, automaticBackfill or context',
    )
  }
  badCron(cron, timezone)
  return {
    command: {
      ...command,
      ...(cron === undefined ? {} : { cron }),
      ...(timezone === undefined ? {} : { timezone }),
      ...(queueName === undefined ? {} : { queueName }),
      ...(automaticBackfill === undefined ? {} : { automaticBackfill }),
      ...(context === undefined ? {} : { context }),
    },
    expectedCount,
    targetIds: [command.name],
    parameters: { ...parameters, ...recorded, changed: changed.join(',') },
  }
}

export function parseCreateBody(body: unknown): StandaloneParsed<CreateCommand> {
  const fields = objectBody(body)
  const name = requiredName(fields, 'name', maxNameLength)
  const workflowName = requiredName(fields, 'workflowName', maxNameLength)
  const application = requiredName(fields, 'application', maxNameLength)
  const cron = requiredName(fields, 'cron', maxNameLength)
  const timezone = optionalName(fields, 'timezone', maxNameLength)
  const queueName = optionalName(fields, 'queueName', maxNameLength)
  const automaticBackfill = booleanOf(fields, 'automaticBackfill') ?? false
  const contextText = requiredText(fields, 'context')
  const context = portableBadRequest(() => parsePortableContext(contextText))
  const requestId = requestIdOf(fields)
  const expectedCount = expectedCountOf(fields)
  badCron(cron, timezone)
  return {
    command: {
      requestId,
      name,
      workflowName,
      application,
      cron,
      ...(timezone === undefined ? {} : { timezone }),
      ...(queueName === undefined ? {} : { queueName }),
      automaticBackfill,
      context,
    },
    expectedCount,
    targetIds: [name],
    parameters: {
      workflowName,
      application,
      cron,
      ...(timezone === undefined ? {} : { timezone }),
      ...(queueName === undefined ? {} : { queueName }),
      automaticBackfill,
      serialization: 'superjson',
      contextChars: contextText.length,
      requestId,
      expectedCount,
    },
  }
}

function nameOf(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || !('name' in body)) {
    return []
  }
  const name = (body as { name: unknown }).name
  return typeof name === 'string' && name.length > 0 && name.length <= maxNameLength ? [name] : []
}

function failure(status: number, error: Failure['error'], message: string): Failure {
  return { status, error, message }
}

export function checkExisting(
  action: Exclude<ScheduleActionName, 'create'>,
  command: NamedCommand,
  context: ScheduleActionContext,
  connectionId: string,
): Failure | null {
  const schedule = context.schedule
  if (schedule === null) {
    return failure(
      404,
      'not_found',
      `No schedule named ${command.name} exists in this database. Nothing was changed.`,
    )
  }
  const owner = context.applications.find((found) => found.name === schedule.application)
  const refusal = scheduleRefusal(action, schedule, {
    typescript: owner?.typescript ?? 0,
    python: owner?.python ?? 0,
  })
  if (refusal !== null) {
    return failure(409, 'not_applicable', refusal)
  }
  if (scopeOfSchedule(connectionId, schedule, context.digest) !== command.scope) {
    return failure(
      409,
      'count_changed',
      `The schedule ${command.name} changed since the confirmation was shown. Nothing was changed. Open the confirmation again.`,
    )
  }
  return null
}

export function checkCreate(
  command: Pick<CreateCommand, 'name' | 'application'>,
  context: ScheduleActionContext,
): Failure | null {
  if (context.schedule !== null) {
    return failure(
      409,
      'not_applicable',
      `A schedule named ${command.name} already exists, so nothing was created. Pick another name, or edit that schedule.`,
    )
  }
  const evidence = context.applications.find((found) => found.name === command.application)
  const refusal = languageRefusal(
    'create',
    languageOfApplication(command.application, {
      typescript: evidence?.typescript ?? 0,
      python: evidence?.python ?? 0,
    }),
  )
  return refusal === null ? null : failure(409, 'not_applicable', refusal)
}

function precheckExisting(action: Exclude<ScheduleActionName, 'create'>) {
  return async (
    deps: ConnectionDeps,
    command: NamedCommand,
    context: ScheduleActionContext,
    connection: ActiveConnection,
  ): Promise<Failure | null> =>
    (await connectionChanged(deps.pool, connectionOfScope(command.scope), connection)) ??
    checkExisting(action, command, context, connection.id)
}

function succeededWith(action: ScheduleActionName) {
  return (
    command: { name: string },
    plan: { affected?: number },
    result: unknown,
  ): ScheduleOutcome => {
    const workflowIds = Array.isArray(result) ? result : typeof result === 'string' ? [result] : []
    return {
      outcome: 'succeeded',
      action,
      name: command.name,
      affected: plan.affected ?? 1,
      workflowIds,
    }
  }
}

type Specs<Command, Call, Result> = StandaloneSpec<
  Command,
  Call,
  Result,
  ScheduleOutcome,
  ScheduleActionContext
>

function simpleSpec(
  action: 'pause' | 'resume' | 'delete',
  nothingDone: string,
): Specs<NamedCommand, ScheduleNameRequest, void> {
  return {
    action: scheduleAuditAction(action),
    unit: 'schedule',
    nothingDone,
    parse: parseNameOnly,
    rawTargets: nameOf,
    precheck: precheckExisting(action),
    plan: (command) => ({
      call: { name: command.name },
      targetIds: [command.name],
      parameters: {},
      extra: { name: command.name },
    }),
    succeeded: succeededWith(action),
    verify: (command, after) => {
      const found = after.schedule
      if (action === 'delete') {
        return found === null ? null : `${command.name} still exists.`
      }
      const wanted = action === 'pause' ? 'PAUSED' : 'ACTIVE'
      return found?.status === wanted
        ? null
        : `${command.name} is not ${wanted} afterwards (it may have been changed or deleted meanwhile).`
    },
  }
}

const pauseSpec = simpleSpec('pause', 'Nothing was paused.')
const resumeSpec = simpleSpec('resume', 'Nothing was resumed.')
const deleteSpec = simpleSpec('delete', 'Nothing was deleted.')

const triggerSpec: Specs<NamedCommand, ScheduleNameRequest, string> = {
  action: scheduleAuditAction('trigger'),
  unit: 'schedule',
  nothingDone: 'Nothing was triggered.',
  parse: parseNameOnly,
  rawTargets: nameOf,
  precheck: async (deps, command, context, connection) => {
    const refused =
      (await connectionChanged(deps.pool, connectionOfScope(command.scope), connection)) ??
      checkExisting('trigger', command, context, connection.id)
    if (refused !== null) {
      return refused
    }
    const earlier = await findEarlierAttempt(
      deps.pool,
      scheduleAuditAction('trigger'),
      command.requestId,
    )
    if (earlier !== null) {
      return failure(
        409,
        'already_attempted',
        `This confirmation was already used to trigger ${command.name} (${earlier}). DBOS gives a trigger no request key, so a second trigger would start a second run. Check the workflows of this schedule, then open the confirmation again if you want another run.`,
      )
    }
    return null
  },
  plan: (command) => ({
    call: { name: command.name },
    targetIds: [command.name],
    parameters: {},
    extra: { name: command.name },
  }),
  succeeded: succeededWith('trigger'),
  recorded: (_command, _plan, workflowId) => `started workflow ${workflowId}`,
}

function countOrProblem(
  schedule: ScheduleSummary,
  start: Date,
  end: Date,
): { count: number; capped: boolean } | { problem: string } {
  try {
    return countScheduleTicks(
      { cron: schedule.cron, timezone: schedule.timezone, start, end },
      backfillCap,
    )
  } catch (error) {
    if (error instanceof ScheduleTickError) {
      return { problem: error.message }
    }
    throw error
  }
}

const backfillSpec: Specs<BackfillCommand, BackfillRequest, string[]> = {
  action: scheduleAuditAction('backfill'),
  unit: 'run',
  nothingDone: 'Nothing was enqueued.',
  parse: parseBackfillBody,
  rawTargets: nameOf,
  precheck: precheckExisting('backfill'),
  plan: (command, context) => {
    const schedule = context.schedule
    if (schedule === null) {
      return failure(404, 'not_found', `No schedule named ${command.name} exists.`)
    }
    const counted = countOrProblem(schedule, command.start, command.end)
    if ('problem' in counted) {
      return failure(409, 'not_applicable', counted.problem)
    }
    if (counted.capped) {
      return failure(
        409,
        'too_many',
        `This range holds more than ${backfillCap.toLocaleString('en-US')} runs, which is more than one backfill may enqueue. Choose a shorter range. Nothing was enqueued.`,
      )
    }
    if (counted.count === 0) {
      return failure(
        409,
        'not_applicable',
        'No run of this schedule falls in this range, so nothing would be enqueued.',
      )
    }
    return {
      call: { name: command.name, start: command.start, end: command.end },
      targetIds: [command.name],
      parameters: { runs: counted.count },
      extra: { name: command.name },
      affected: counted.count,
    }
  },
  succeeded: succeededWith('backfill'),
  recorded: (_command, _plan, ids) => {
    const first = ids[0] ?? 'none'
    const last = ids[ids.length - 1] ?? 'none'
    return `covered ${ids.length} runs: ${first} through ${last}`
  },
}

const updateSpec: Specs<UpdateCommand, ScheduleUpdateRequest, void> = {
  action: scheduleAuditAction('update'),
  unit: 'schedule',
  nothingDone: 'Nothing was changed.',
  parse: parseUpdateBody,
  rawTargets: nameOf,
  precheck: precheckExisting('update'),
  plan: (command) => ({
    call: {
      name: command.name,
      ...(command.cron === undefined ? {} : { schedule: command.cron }),
      ...(command.timezone === undefined ? {} : { cronTimezone: command.timezone }),
      ...(command.queueName === undefined ? {} : { queueName: command.queueName }),
      ...(command.automaticBackfill === undefined
        ? {}
        : { automaticBackfill: command.automaticBackfill }),
      ...(command.context === undefined ? {} : { context: command.context }),
    },
    targetIds: [command.name],
    parameters: {},
    extra: { name: command.name },
  }),
  succeeded: succeededWith('update'),
  verify: (command, after) => {
    const found = after.schedule
    if (found === null) {
      return `${command.name} no longer exists, so the change was not kept.`
    }
    const stale =
      (command.cron !== undefined && found.cron !== command.cron) ||
      (command.timezone !== undefined && found.timezone !== command.timezone) ||
      (command.queueName !== undefined && found.queue !== command.queueName) ||
      (command.automaticBackfill !== undefined &&
        found.automaticBackfill !== command.automaticBackfill)
    return stale ? `${command.name} does not hold the changes afterwards.` : null
  },
}

const createSpec: Specs<CreateCommand, ScheduleCreateRequest, void> = {
  action: scheduleAuditAction('create'),
  unit: 'schedule',
  nothingDone: 'Nothing was created.',
  parse: parseCreateBody,
  rawTargets: nameOf,
  precheck: async (_deps, command, context) => checkCreate(command, context),
  plan: (command) => ({
    call: {
      name: command.name,
      workflowName: command.workflowName,
      application: command.application,
      schedule: command.cron,
      context: command.context,
      automaticBackfill: command.automaticBackfill,
      ...(command.timezone === undefined ? {} : { cronTimezone: command.timezone }),
      ...(command.queueName === undefined ? {} : { queueName: command.queueName }),
    },
    targetIds: [command.name],
    parameters: {},
    extra: { name: command.name },
  }),
  succeeded: succeededWith('create'),
  verify: (command, after) =>
    after.schedule === null ? `${command.name} does not exist afterwards.` : null,
}

function seamsFor<Command extends ReadCommand, Call, Result>(
  seams: ScheduleSeams,
  perform: StandaloneSeams<Call, Result>['perform'],
  owner = false,
): StandaloneSeams<Call, Result, ScheduleActionContext, Command> {
  return {
    perform,
    writeTarget: seams.writeTarget,
    readContext: (url, settings, command) =>
      seams.readContext(url, settings, { ...command, owner }),
  }
}

export function scheduleActionEndpoint(
  action: ScheduleActionName,
  deps: ConnectionDeps,
  request: Request,
  seams: ScheduleSeams = realSeams,
): Promise<Response> {
  switch (action) {
    case 'pause':
      return runStandalone(deps, request, seamsFor(seams, seams.pause), pauseSpec)
    case 'resume':
      return runStandalone(deps, request, seamsFor(seams, seams.resume), resumeSpec)
    case 'delete':
      return runStandalone(deps, request, seamsFor(seams, seams.delete), deleteSpec)
    case 'trigger':
      return runStandalone(deps, request, seamsFor(seams, seams.trigger, true), triggerSpec)
    case 'backfill':
      return runStandalone(deps, request, seamsFor(seams, seams.backfill, true), backfillSpec)
    case 'update':
      return runStandalone(deps, request, seamsFor(seams, seams.update, true), updateSpec)
    case 'create':
      return runStandalone(deps, request, seamsFor(seams, seams.create), createSpec)
  }
}

export async function scheduleContextEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: ScheduleSeams = realSeams,
): Promise<Response> {
  await principalFor(deps, request)
  const target = await seams.readTarget(deps, request)
  if (target.state === 'none') {
    return failureResponse(failure(409, 'no_active_connection', 'no DBOS connection is active'))
  }
  if (target.state === 'unusable') {
    return failureResponse(failure(409, 'connection_unusable', target.message))
  }
  const params = new URL(request.url).searchParams
  const name = params.get('name')
  if (name !== null && (name === '' || name.length > maxNameLength)) {
    return failureResponse(
      failure(400, 'bad_request', `name must be 1 to ${maxNameLength} characters`),
    )
  }
  const read = await readContextOrRefusal(deps, target.readUrl, (url, settings) =>
    seams.readContext(url, settings, {
      name: name ?? '',
      ...(params.get('applications') === '1' ? { application: '' } : { owner: true }),
    }),
  )
  if ('failure' in read) {
    return failureResponse(read.failure)
  }
  const { schedule, applications, schemaVersion } = read.context
  let ticks: TicksView | null = null
  if (schedule !== null && params.has('start') && params.has('end')) {
    try {
      const range = rangeOf({ start: params.get('start'), end: params.get('end') })
      ticks = countOrProblem(schedule, range.start, range.end)
    } catch (error) {
      if (error instanceof BadRequest) {
        return failureResponse(failure(400, 'bad_request', error.message))
      }
      throw error
    }
  }
  const view: ScheduleContextView = {
    schemaVersion,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    schedule,
    scope:
      schedule === null
        ? null
        : scopeOfSchedule(target.connectionId, schedule, read.context.digest),
    applications,
    ticks,
  }
  return json(200, view)
}

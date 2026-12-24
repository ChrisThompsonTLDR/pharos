import {
  DatabaseFailure,
  InvalidStoredDataError,
  isStatementTimeout,
  QueryTimeoutError,
} from './errors'
import {
  activeFilters,
  applicationScanCap,
  defaultFacetWorkMemMb,
  defaultScanRows,
  type FilterField,
  facetExpandedLimit,
  facetTopLimit,
  type WorkflowFilters,
} from './filters'
import { type ReadOnlySession, withGatedReadSession } from './gate'
import {
  type CatalogCoverage,
  type CatalogIndex,
  indexTable,
  recognizeCatalog,
} from './indexRecipes'
import { maxLoadedPayloadBytes, overviewLimit } from './limits'
import type { SearchScope, WorkflowSort } from './listOrder'
import { type ExtentRow, narrowedRange } from './narrowedRange'
import { describePayload, jsonSerializations, type PayloadPart } from './payload'
import {
  type QueueConfigRow,
  type QueueDepthRow,
  type QueueList,
  summarizeQueues,
} from './queueSummary'
import type { ListRange, TimeRange } from './range'
import { inRequestOrder } from './requestOrder'
import { type ContextSummary, classifyContext } from './scheduleContext'

export type { ContextFormat } from './scheduleContext'

import {
  applicationLanguagesQuery,
  applicationsQuery,
  bulkTargetsQuery,
  type Cursor,
  cappedCountQuery,
  communicationPageSize,
  communicationTotalsQuery,
  descendantDepthCap,
  descendantsQuery,
  durationsByNameQuery,
  eventsQuery,
  existingWorkflowsQuery,
  type FacetSummary,
  facetsQuery,
  filterExtentQuery,
  forkQueueCap,
  type HistoryPosition,
  historyQuery,
  inlinePayloadLimitBytes,
  type LineageKind,
  lineageDepthCap,
  lineageQuery,
  listWorkflowsQuery,
  type NotificationPosition,
  notificationsQuery,
  oldestEnqueuedQuery,
  overviewCountsQuery,
  type PayloadSide,
  payloadBodyQuery,
  queueCap,
  queueConfigQuery,
  queueDepthQuery,
  queueDepthScanCap,
  queuesByNameQuery,
  queuesQuery,
  queueWaitingQuery,
  queueWaitQuery,
  type RelatedKind,
  rateBucketCount,
  rateBucketsQuery,
  recentExecutorsQuery,
  registeredQueuesQuery,
  relatedCountQuery,
  relatedPageQuery,
  relatedPageSize,
  scanSinceQuery,
  scheduleByNameQuery,
  scheduleCap,
  schedulesQuery,
  sortedWorkflowsQuery,
  stepBarBuckets,
  stepBarsQuery,
  stepPageSize,
  storedStepExistsQuery,
  storedStepsQuery,
  streamKeysQuery,
  streamValuesQuery,
  unreadableColumnsQuery,
  type ValueLimits,
  type ValueTarget,
  valueBodyQuery,
  workflowDetailQuery,
  workflowForDeleteQuery,
  workflowForForkQuery,
  workflowForRestartQuery,
  workflowIndexesQuery,
  workflowPayloadsQuery,
  workflowStatusQuery,
  workflowStepsQuery,
  workflowStepTotalsQuery,
} from './statements'

import { dbosSchema } from './window'

export type { Cursor, RelatedKind }
export { overviewLimit, queueCap, queueDepthScanCap, rateBucketCount, relatedPageSize }

export type ReadSettings = { statementTimeoutMs: number; poolSize: number }
export type OneShotReadSettings = {
  statementTimeoutMs: number
  poolSize?: number
  workMemMb?: number
}

export const countCap = 10_000
export { applicationScanCap, facetExpandedLimit, facetTopLimit } from './filters'
export const maxPageSize = 200

export type StepBarState = 'completed' | 'failed' | 'running'

export type StepBar = { state: StepBarState; durationMs: number; steps: number }

export type WorkflowSummary = {
  id: string
  status: string
  name: string
  queue: string | null
  executorId: string | null
  applicationVersion: string | null
  applicationName: string | null
  createdAt: number
  startedAt: number | null
  completedAt: number | null
  recoveryAttempts: number
  bars: StepBar[]
}

export type WorkflowDetail = Omit<WorkflowSummary, 'bars'> & {
  serialization: string | null
  error: string | null
  errorBytes: number | null
}

export type WorkflowPage = {
  workflows: WorkflowSummary[]
  nothingBeyond: boolean
  next: Cursor | null
  nextOffset: number | null
}

export type Total = { count: number; capped: boolean }

export type FacetValue = { value: string | null; count: number; capped: boolean }

type ListRow = {
  workflow_uuid: string
  status: string
  name: string
  queue_name: string | null
  executor_id: string | null
  application_version: string | null
  application_name: string | null
  created_at: string
  started_at_epoch_ms: string | null
  completed_at: string | null
  recovery_attempts: number | null
}

type DetailRow = ListRow & {
  serialization: string | null
  error: string | null
  error_bytes: number | null
}

type BarRow = {
  workflow_uuid: string
  bucket: number
  steps: number
  duration_ms: string
  failed: boolean
  running: boolean
}

function milliseconds(column: string, value: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new DatabaseFailure(`${column} holds ${value}, which is not a whole number`)
  }
  return parsed
}

function optionalMilliseconds(column: string, value: string | null): number | null {
  return value === null ? null : milliseconds(column, value)
}

function summaryOf(row: ListRow): Omit<WorkflowSummary, 'bars'> {
  return {
    id: row.workflow_uuid,
    status: row.status,
    name: row.name,
    queue: row.queue_name,
    executorId: row.executor_id,
    applicationVersion: row.application_version,
    applicationName: row.application_name,
    createdAt: milliseconds('created_at', row.created_at),
    startedAt: optionalMilliseconds('started_at_epoch_ms', row.started_at_epoch_ms),
    completedAt: optionalMilliseconds('completed_at', row.completed_at),
    recoveryAttempts: row.recovery_attempts ?? 0,
  }
}

async function read<T>(
  url: string,
  settings: OneShotReadSettings,
  work: (session: ReadOnlySession, schemaVersion: number) => Promise<T>,
): Promise<T> {
  try {
    return await withGatedReadSession(url, work, settings)
  } catch (error) {
    if (isStatementTimeout(error)) {
      throw new QueryTimeoutError(settings.statementTimeoutMs)
    }
    throw error
  }
}

function barState(row: BarRow): StepBarState {
  if (row.failed) {
    return 'failed'
  }
  return row.running ? 'running' : 'completed'
}

async function stepBars(
  session: ReadOnlySession,
  workflowIds: readonly string[],
): Promise<Map<string, StepBar[]>> {
  const bars = new Map<string, StepBar[]>()
  if (workflowIds.length === 0) {
    return bars
  }
  const query = stepBarsQuery(workflowIds)
  for (const row of await session.rows<BarRow>(query.statement, query.values)) {
    if (row.bucket < 0 || row.bucket >= stepBarBuckets) {
      throw new DatabaseFailure(
        `a step bar bucket ${row.bucket} is outside 0 to ${stepBarBuckets - 1}`,
      )
    }
    const own = bars.get(row.workflow_uuid) ?? []
    own.push({
      state: barState(row),
      durationMs: milliseconds('the step duration', row.duration_ms),
      steps: row.steps,
    })
    bars.set(row.workflow_uuid, own)
  }
  return bars
}

export type SortedWindow = { sort: WorkflowSort; cap: number; offset: number }

type ListInput = {
  range: ListRange
  after: Cursor | null
  limit: number
  filters?: WorkflowFilters
  search?: SearchScope | null
  order?: SortedWindow | null
  scan?: number | null
  since?: number | null
}

function listQueryOf(input: ListInput, limit: number) {
  const { range, after, filters = {}, search = null, order = null, scan = null, since } = input
  if (order === null) {
    return listWorkflowsQuery(range, after, limit + 1, filters, search, scan, since)
  }
  if (after !== null) {
    throw new RangeError('a sorted list pages by offset, not by a cursor')
  }
  if (!Number.isInteger(order.cap) || order.cap < 1) {
    throw new RangeError('the sort cap must be a positive whole number')
  }
  if (!Number.isInteger(order.offset) || order.offset < 0) {
    throw new RangeError('the sort offset must be a whole number of zero or more')
  }
  return sortedWorkflowsQuery(
    range,
    order.sort,
    order.cap,
    order.offset,
    limit + 1,
    filters,
    search,
    scan,
    since,
  )
}

async function pageIn(session: ReadOnlySession, input: ListInput): Promise<WorkflowPage> {
  const { limit, order = null } = input
  if (!Number.isInteger(limit) || limit < 1 || limit > maxPageSize) {
    throw new RangeError(`the page size must be a whole number between 1 and ${maxPageSize}`)
  }
  const query = listQueryOf(input, limit)
  const rows = await session.rows<ListRow>(query.statement, query.values)
  const shown = rows.slice(0, limit)
  const bars = await stepBars(
    session,
    shown.map((row) => row.workflow_uuid),
  )
  const workflows = shown.map(
    (row): WorkflowSummary => ({
      ...summaryOf(row),
      bars: bars.get(row.workflow_uuid) ?? [],
    }),
  )
  const last = workflows.at(-1)
  const more = rows.length > limit && last !== undefined
  return {
    workflows,
    nothingBeyond: rows.length <= limit,
    next: more && order === null ? { createdAt: last.createdAt, workflowId: last.id } : null,
    nextOffset: more && order !== null ? order.offset + limit : null,
  }
}

export type ScanProbe = { cut: boolean; since: number | null }

async function scanProbeIn(
  session: ReadOnlySession,
  range: ListRange,
  scan: number,
): Promise<ScanProbe> {
  const query = scanSinceQuery(range, scan)
  const rows = await session.rows<{ created_at: string }>(query.statement, query.values)
  const [oldest] = rows
  if (oldest === undefined || rows.length < 2) {
    return { cut: false, since: null }
  }
  return { cut: true, since: milliseconds('created_at', oldest.created_at) }
}

export async function readScanProbe(
  url: string,
  range: ListRange,
  scan: number,
  settings: ReadSettings,
): Promise<ScanProbe> {
  return read(url, settings, (session) => scanProbeIn(session, range, scan))
}

async function totalIn(
  session: ReadOnlySession,
  range: TimeRange,
  filters: WorkflowFilters,
  search: SearchScope | null,
  scan: number | null,
  narrow = false,
): Promise<Total> {
  const span =
    narrow && scan === null
      ? await narrowedRange(range, filters, async (within, field, values) => {
          const extent = filterExtentQuery(within, field, values)
          const [row] = await session.rows<ExtentRow>(extent.statement, extent.values)
          return row
        })
      : range
  if (span === null) {
    return { count: 0, capped: false }
  }
  const several = activeFilters(filters).length > 1 || search !== null
  const shrunk = (span.toMs - span.fromMs) * 4 <= range.toMs - range.fromMs
  const query = cappedCountQuery(span, countCap, filters, search, scan, !(several && shrunk))
  const [row] = await session.rows<{ total: number }>(query.statement, query.values)
  if (row === undefined) {
    throw new DatabaseFailure('the count query returned no row')
  }
  return { count: Math.min(row.total, countCap), capped: row.total > countCap }
}

type FacetRow = { facet: FilterField | null; value: string | null; total: number; rank: number }

export type FacetRead = {
  values: FacetValue[]
  more: boolean
  scanned: number
  approximate: boolean
  matched: number
  scanRows: number
  scanSince: number | null
}

export async function readFacets<F extends FilterField>(
  url: string,
  input: {
    fields: readonly F[]
    range: TimeRange
    filters: WorkflowFilters
    expanded: readonly FilterField[]
    scanCap?: number
    workMemMb?: number
    search?: SearchScope | null
  },
  settings: ReadSettings,
): Promise<Record<F, FacetRead>> {
  const scanCap = input.scanCap ?? defaultScanRows
  const limitOf = (field: FilterField) =>
    input.expanded.includes(field) ? facetExpandedLimit : facetTopLimit
  const query = facetsQuery(
    input.fields.map((field) => ({ field, shown: limitOf(field) })),
    input.range,
    input.filters,
    countCap,
    scanCap,
    input.search ?? null,
  )
  const workMemMb = input.workMemMb ?? defaultFacetWorkMemMb
  const { rows, probe } = await read(url, { ...settings, workMemMb }, async (session) => ({
    rows: await session.rows<FacetRow>(query.statement, query.values),
    probe: await scanProbeIn(session, input.range, scanCap),
  }))
  const summary = (label: FacetSummary) => {
    const row = rows.find((candidate) => candidate.facet === null && candidate.value === label)
    if (row === undefined) {
      throw new DatabaseFailure(`the facet query returned no ${label} count`)
    }
    return row.total
  }
  const scanned = summary('scanned')
  const approximate = summary('beyond') > 0
  const matched = summary('matched')
  const facets = {} as Record<F, FacetRead>
  for (const field of input.fields) {
    const limit = limitOf(field)
    const chosen = new Set<string | null>(input.filters[field] ?? [])
    const values: FacetValue[] = []
    let others = 0
    for (const row of rows) {
      if (row.facet !== field) {
        continue
      }
      if (!chosen.has(row.value)) {
        others += 1
        if (others > limit) {
          continue
        }
      }
      values.push({
        value: row.value,
        count: Math.min(row.total, countCap),
        capped: row.total > countCap,
      })
    }
    facets[field] = {
      values,
      more: others > limit,
      scanned,
      approximate,
      matched,
      scanRows: scanCap,
      scanSince: probe.since,
    }
  }
  return facets
}

type ApplicationRow = { value: string | null; total: number; scanned: number; beyond: number }

export async function readApplications(
  url: string,
  input: { range: TimeRange; scanCap?: number },
  settings: ReadSettings,
): Promise<FacetRead> {
  const query = applicationsQuery(
    input.range,
    facetExpandedLimit,
    countCap,
    input.scanCap ?? applicationScanCap,
  )
  const rows = await read(url, settings, (session) =>
    session.rows<ApplicationRow>(query.statement, query.values),
  )
  const scanned = rows[0]?.scanned ?? 0
  return {
    values: rows.slice(0, facetExpandedLimit).map((row) => ({
      value: row.value,
      count: Math.min(row.total, countCap),
      capped: row.total > countCap,
    })),
    more: rows.length > facetExpandedLimit,
    scanned,
    approximate: (rows[0]?.beyond ?? 0) > 0,
    matched: scanned,
    scanRows: input.scanCap ?? applicationScanCap,
    scanSince: null,
  }
}

export async function readUnreadableFields<F extends FilterField>(
  url: string,
  fields: readonly F[],
  settings: ReadSettings,
): Promise<F[]> {
  const { query, fieldOf } = unreadableColumnsQuery(fields)
  const rows = await read(url, settings, (session) =>
    session.rows<{ column_name: string }>(query.statement, query.values),
  )
  return rows.map((row) => fieldOf(row.column_name))
}

export async function listWorkflows(
  url: string,
  input: ListInput,
  settings: ReadSettings,
): Promise<WorkflowPage> {
  return read(url, settings, (session) => pageIn(session, input))
}

export async function countWorkflows(
  url: string,
  range: TimeRange,
  settings: ReadSettings,
  filters: WorkflowFilters = {},
): Promise<Total> {
  return read(url, settings, (session) => totalIn(session, range, filters, null, null))
}

export async function readWorkflowList(
  url: string,
  input: ListInput & { totalRange: TimeRange | null },
  settings: ReadSettings,
): Promise<WorkflowPage & { total: Total | null }> {
  return read(url, settings, async (session) => {
    const page = await pageIn(session, input)
    if (input.totalRange === null) {
      return { ...page, total: null }
    }
    const whole = input.after === null && (input.order?.offset ?? 0) === 0 && page.nothingBeyond
    const total = whole
      ? { count: page.workflows.length, capped: false }
      : await totalIn(
          session,
          input.totalRange,
          input.filters ?? {},
          input.search ?? null,
          input.scan ?? null,
          true,
        )
    return { ...page, total }
  })
}

export type ScheduleSummary = {
  name: string
  workflow: string
  cron: string
  status: string
  queue: string | null
  application: string | null
  timezone: string | null
  automaticBackfill: boolean
  lastFiredAt: string | null
  context: ContextSummary
}

export type ScheduleList = {
  schedules: ScheduleSummary[]
  capped: boolean
  schemaVersion: number
}

type ScheduleRow = {
  schedule_name: string
  workflow_name: string
  schedule: string
  status: string
  queue_name: string | null
  application_name: string | null
  cron_timezone: string | null
  automatic_backfill: boolean
  last_fired_at: string | null
  context_bytes: number
  context_head: string
  context_marker: boolean
}

function summarizeSchedule(row: ScheduleRow): ScheduleSummary {
  return {
    name: row.schedule_name,
    workflow: row.workflow_name,
    cron: row.schedule,
    status: row.status,
    queue: row.queue_name,
    application: row.application_name,
    timezone: row.cron_timezone,
    automaticBackfill: row.automatic_backfill,
    lastFiredAt: row.last_fired_at,
    context: classifyContext({
      head: row.context_head,
      marker: row.context_marker,
      bytes: row.context_bytes,
    }),
  }
}

export async function listSchedules(url: string, settings: ReadSettings): Promise<ScheduleList> {
  return read(url, settings, async (session, schemaVersion) => {
    const query = schedulesQuery()
    const rows = await session.rows<ScheduleRow>(query.statement, query.values)
    return {
      schemaVersion,
      capped: rows.length > scheduleCap,
      schedules: rows.slice(0, scheduleCap).map(summarizeSchedule),
    }
  })
}

export type ApplicationLanguages = { name: string; typescript: number; python: number }

export type ScheduleActionContext = {
  schemaVersion: number
  schedule: ScheduleSummary | null
  digest: string | null
  applications: ApplicationLanguages[]
}

type LanguageRow = { application_name: string; serialization: string | null; workflows: number }

const firstScheduleActionSchema = 126

export async function readScheduleActionContext(
  url: string,
  settings: ReadSettings,
  need: { name: string | null; applications: 'all' | 'owner' | 'none' },
): Promise<ScheduleActionContext> {
  return read(url, settings, async (session, schemaVersion): Promise<ScheduleActionContext> => {
    if (schemaVersion < firstScheduleActionSchema) {
      return { schemaVersion, schedule: null, digest: null, applications: [] }
    }
    let schedule: ScheduleSummary | null = null
    let digest: string | null = null
    if (need.name !== null) {
      const query = scheduleByNameQuery(need.name)
      const found = await session.rows<ScheduleRow & { context_digest: string }>(
        query.statement,
        query.values,
      )
      const row = found[0]
      schedule = row === undefined ? null : summarizeSchedule(row)
      digest = row === undefined ? null : row.context_digest
    }
    const applications = new Map<string, ApplicationLanguages>()
    const owner = schedule?.application ?? null
    if (need.applications === 'all' || (need.applications === 'owner' && owner !== null)) {
      const query = applicationLanguagesQuery()
      for (const row of await session.rows<LanguageRow>(query.statement, query.values)) {
        if (need.applications === 'owner' && row.application_name !== owner) {
          continue
        }
        const entry = applications.get(row.application_name) ?? {
          name: row.application_name,
          typescript: 0,
          python: 0,
        }
        if (row.serialization === 'js_superjson') {
          entry.typescript += row.workflows
        } else if (row.serialization === 'py_pickle') {
          entry.python += row.workflows
        }
        applications.set(row.application_name, entry)
      }
    }
    return { schemaVersion, schedule, digest, applications: [...applications.values()] }
  })
}

export async function readWorkflowDetail(
  url: string,
  workflowId: string,
  settings: ReadSettings,
): Promise<WorkflowDetail | null> {
  return read(url, settings, async (session) => {
    const query = workflowDetailQuery(workflowId)
    const [row] = await session.rows<DetailRow>(query.statement, query.values)
    if (row === undefined) {
      return null
    }
    return {
      ...summaryOf(row),
      serialization: row.serialization,
      error: row.error,
      errorBytes: row.error_bytes,
    }
  })
}

export type WorkflowStep = {
  number: number
  name: string
  startedAt: number | null
  completedAt: number | null
  failed: boolean
  childWorkflowId: string | null
}

export type WorkflowStepsPage = {
  steps: WorkflowStep[]
  next: number | null
  total: number | null
  firstStepNumber: number | null
}

type StepRow = {
  function_id: number
  function_name: string
  started_at_epoch_ms: string | null
  completed_at_epoch_ms: string | null
  failed: boolean
  child_workflow_id: string | null
}

type StepTotalsRow = { total: number; first_step: number | null }

function stepOf(row: StepRow): WorkflowStep {
  const startedAt = optionalMilliseconds('started_at_epoch_ms', row.started_at_epoch_ms)
  const completedAt = optionalMilliseconds('completed_at_epoch_ms', row.completed_at_epoch_ms)
  if (startedAt !== null && completedAt !== null && completedAt < startedAt) {
    throw new InvalidStoredDataError(`step ${row.function_id} completed before it started`)
  }
  return {
    number: row.function_id,
    name: row.function_name,
    startedAt,
    completedAt,
    failed: row.failed,
    childWorkflowId: row.child_workflow_id,
  }
}

export async function readWorkflowSteps(
  url: string,
  input: { workflowId: string; after: number | null; withTotals: boolean },
  settings: ReadSettings,
): Promise<WorkflowStepsPage> {
  return read(url, settings, async (session) => {
    const page = workflowStepsQuery(input.workflowId, input.after)
    const rows = await session.rows<StepRow>(page.statement, page.values)
    let counted: StepTotalsRow | undefined
    if (input.withTotals) {
      const totals = workflowStepTotalsQuery(input.workflowId)
      ;[counted] = await session.rows<StepTotalsRow>(totals.statement, totals.values)
      if (counted === undefined) {
        throw new DatabaseFailure('the step count query returned no row')
      }
    }
    const steps = rows.slice(0, stepPageSize).map(stepOf)
    const last = steps.at(-1)
    return {
      steps,
      next: rows.length > stepPageSize && last !== undefined ? last.number : null,
      total: counted?.total ?? null,
      firstStepNumber: counted?.first_step ?? null,
    }
  })
}

export type RelatedWorkflow =
  | { id: string; found: true; name: string; status: string; createdAt: number }
  | { id: string; found: false }

export type WorkflowLineage = {
  parents: RelatedWorkflow[]
  parentsTruncated: boolean
  forkSources: RelatedWorkflow[]
  forkSourcesTruncated: boolean
}

export type RelatedPage = {
  workflows: FoundWorkflow[]
  next: Cursor | null
  total: number | null
}

export type FoundWorkflow = Extract<RelatedWorkflow, { found: true }>

type LineageRow = {
  ref_id: string
  is_cycle: boolean
  found: boolean
  name: string | null
  status: string | null
  created_at: string | null
}

type RelatedRow = {
  workflow_uuid: string
  name: string | null
  status: string | null
  created_at: string | null
}

function foundWorkflow(
  id: string,
  name: string | null,
  status: string | null,
  createdAt: string | null,
): FoundWorkflow {
  if (name === null || status === null || createdAt === null) {
    throw new InvalidStoredDataError(`workflow ${id} has no name, status or creation time`)
  }
  return { id, found: true, name, status, createdAt: milliseconds('created_at', createdAt) }
}

function lineageEntry(row: LineageRow): RelatedWorkflow {
  if (row.is_cycle) {
    throw new InvalidStoredDataError(`workflow ${row.ref_id} is its own ancestor in the chain`)
  }
  if (!row.found) {
    return { id: row.ref_id, found: false }
  }
  return foundWorkflow(row.ref_id, row.name, row.status, row.created_at)
}

async function lineageIn(
  session: ReadOnlySession,
  kind: LineageKind,
  workflowId: string,
): Promise<{ entries: RelatedWorkflow[]; truncated: boolean }> {
  const query = lineageQuery(kind, workflowId)
  const rows = await session.rows<LineageRow>(query.statement, query.values)
  return {
    entries: rows.slice(0, lineageDepthCap).map(lineageEntry),
    truncated: rows.length > lineageDepthCap,
  }
}

export async function readWorkflowLineage(
  url: string,
  workflowId: string,
  settings: ReadSettings,
): Promise<WorkflowLineage> {
  return read(url, settings, async (session) => {
    const parents = await lineageIn(session, 'parent', workflowId)
    const forkSources = await lineageIn(session, 'fork-source', workflowId)
    return {
      parents: parents.entries,
      parentsTruncated: parents.truncated,
      forkSources: forkSources.entries,
      forkSourcesTruncated: forkSources.truncated,
    }
  })
}

export async function readRelatedWorkflows(
  url: string,
  input: { kind: RelatedKind; workflowId: string; after: Cursor | null; withTotal: boolean },
  settings: ReadSettings,
): Promise<RelatedPage> {
  return read(url, settings, async (session) => {
    const page = relatedPageQuery(input.kind, input.workflowId, input.after)
    const rows = await session.rows<RelatedRow>(page.statement, page.values)
    let total: number | null = null
    if (input.withTotal) {
      const count = relatedCountQuery(input.kind, input.workflowId)
      const [counted] = await session.rows<{ total: number }>(count.statement, count.values)
      if (counted === undefined) {
        throw new DatabaseFailure('the related workflow count query returned no row')
      }
      total = counted.total
    }
    const workflows = rows
      .slice(0, relatedPageSize)
      .map((row) => foundWorkflow(row.workflow_uuid, row.name, row.status, row.created_at))
    const last = workflows.at(-1)
    return {
      workflows,
      next:
        rows.length > relatedPageSize && last !== undefined
          ? { createdAt: last.createdAt, workflowId: last.id }
          : null,
      total,
    }
  })
}

export const executorWindowMs = 3_600_000
export const executorScanCap = 10_000

export type ExecutorSummary = {
  executorId: string
  applicationName: string | null
  applicationVersion: string | null
  lastActivityMs: number
  activeWorkflows: number
}

export type ExecutorsView = {
  asOfMs: number
  windowMs: number
  scanCap: number
  executors: ExecutorSummary[]
  truncated: boolean
}

type ExecutorRow = {
  executor_id: string
  application_name: string | null
  application_version: string | null
  last_activity: string | null
  active: number
  beyond_cap: boolean
}

export async function readExecutors(
  url: string,
  input: { nowMs: number; cap?: number },
  settings: ReadSettings,
): Promise<ExecutorsView> {
  const cap = input.cap ?? executorScanCap
  if (!Number.isInteger(cap) || cap < 1) {
    throw new RangeError('the executor scan cap must be a positive whole number')
  }
  const query = recentExecutorsQuery(input.nowMs - executorWindowMs, cap)
  const rows = await read(url, settings, (session) =>
    session.rows<ExecutorRow>(query.statement, query.values),
  )
  const executors: ExecutorSummary[] = []
  for (const row of rows) {
    if (row.last_activity === null) {
      continue
    }
    executors.push({
      executorId: row.executor_id,
      applicationName: row.application_name,
      applicationVersion: row.application_version,
      lastActivityMs: milliseconds('updated_at', row.last_activity),
      activeWorkflows: row.active,
    })
  }
  return {
    asOfMs: input.nowMs,
    windowMs: executorWindowMs,
    scanCap: cap,
    executors,
    truncated: rows.some((row) => row.beyond_cap),
  }
}

export type ScopedWorkflow = { id: string; status: string }

export type CancelScope =
  | { found: false; schemaVersion: number }
  | {
      found: true
      schemaVersion: number
      workflow: ScopedWorkflow
      descendants: ScopedWorkflow[]
      truncated: boolean
    }

async function readDescendants(
  session: ReadOnlySession,
  workflowId: string,
  cap: number,
): Promise<{ descendants: ScopedWorkflow[]; truncated: boolean; tooDeep: boolean }> {
  const query = descendantsQuery(workflowId, cap + 1)
  const rows = await session.rows<{ workflow_uuid: string; status: string; depth: number }>(
    query.statement,
    query.values,
  )
  const seen = new Set([workflowId])
  const descendants: ScopedWorkflow[] = []
  for (const child of rows) {
    if (!seen.has(child.workflow_uuid)) {
      seen.add(child.workflow_uuid)
      descendants.push({ id: child.workflow_uuid, status: child.status })
    }
  }
  const tooDeep = rows.some((child) => child.depth > descendantDepthCap)
  return {
    descendants: descendants.slice(0, cap),
    truncated: tooDeep || rows.length > cap,
    tooDeep,
  }
}

export async function readCancelScope(
  url: string,
  input: { workflowId: string; includeChildren: boolean; cap: number },
  settings: ReadSettings,
): Promise<CancelScope> {
  if (!Number.isInteger(input.cap) || input.cap < 1) {
    throw new RangeError('the scope cap must be a positive whole number')
  }
  return read(url, settings, async (session, schemaVersion): Promise<CancelScope> => {
    const own = workflowStatusQuery(input.workflowId)
    const [row] = await session.rows<{ workflow_uuid: string; status: string }>(
      own.statement,
      own.values,
    )
    if (row === undefined) {
      return { found: false, schemaVersion }
    }
    const workflow = { id: row.workflow_uuid, status: row.status }
    if (!input.includeChildren) {
      return { found: true, schemaVersion, workflow, descendants: [], truncated: false }
    }
    const { descendants, truncated } = await readDescendants(session, workflow.id, input.cap)
    return { found: true, schemaVersion, workflow, descendants, truncated }
  })
}

export type DeleteScope =
  | { found: false; schemaVersion: number }
  | {
      found: true
      schemaVersion: number
      workflow: ScopedWorkflow & { updatedAt: string }
      parent: ScopedWorkflow | null
      descendants: ScopedWorkflow[]
      truncated: boolean
      tooDeep: boolean
    }

export async function readDeleteScope(
  url: string,
  input: { workflowId: string; includeChildren: boolean; cap: number },
  settings: ReadSettings,
): Promise<DeleteScope> {
  if (!Number.isInteger(input.cap) || input.cap < 1) {
    throw new RangeError('the scope cap must be a positive whole number')
  }
  return read(url, settings, async (session, schemaVersion): Promise<DeleteScope> => {
    const own = workflowForDeleteQuery(input.workflowId)
    const [row] = await session.rows<{
      workflow_uuid: string
      status: string
      updated_at: string
      parent_workflow_id: string | null
      parent_status: string | null
    }>(own.statement, own.values)
    if (row === undefined) {
      return { found: false, schemaVersion }
    }
    const workflow = { id: row.workflow_uuid, status: row.status, updatedAt: row.updated_at }
    const parent =
      row.parent_workflow_id !== null && row.parent_status !== null
        ? { id: row.parent_workflow_id, status: row.parent_status }
        : null
    if (!input.includeChildren) {
      return {
        found: true,
        schemaVersion,
        workflow,
        parent,
        descendants: [],
        truncated: false,
        tooDeep: false,
      }
    }
    const { descendants, truncated, tooDeep } = await readDescendants(
      session,
      workflow.id,
      input.cap,
    )
    return { found: true, schemaVersion, workflow, parent, descendants, truncated, tooDeep }
  })
}

export async function readExistingWorkflows(
  url: string,
  workflowIds: readonly string[],
  settings: ReadSettings,
): Promise<string[]> {
  return read(url, settings, async (session) => {
    const query = existingWorkflowsQuery(workflowIds)
    const rows = await session.rows<{ workflow_uuid: string }>(query.statement, query.values)
    return rows.map((row) => row.workflow_uuid)
  })
}

export type BulkTarget = { id: string; status: string; parentStatus: string | null }

export const bulkReadChunk = 1_000

async function targetsIn(
  session: ReadOnlySession,
  workflowIds: readonly string[],
): Promise<BulkTarget[]> {
  const targets: BulkTarget[] = []
  for (let from = 0; from < workflowIds.length; from += bulkReadChunk) {
    const query = bulkTargetsQuery(workflowIds.slice(from, from + bulkReadChunk))
    const rows = await session.rows<{
      workflow_uuid: string
      status: string
      parent_status: string | null
    }>(query.statement, query.values)
    for (const row of rows) {
      targets.push({ id: row.workflow_uuid, status: row.status, parentStatus: row.parent_status })
    }
  }
  return inRequestOrder(targets, workflowIds)
}

export type BulkMatches = {
  schemaVersion: number
  targets: BulkTarget[]
  overCap: boolean
}

export async function readBulkTargets(
  url: string,
  workflowIds: readonly string[],
  settings: ReadSettings,
): Promise<{ schemaVersion: number; targets: BulkTarget[] }> {
  return read(url, settings, async (session, schemaVersion) => ({
    schemaVersion,
    targets: await targetsIn(session, workflowIds),
  }))
}

export async function readBulkMatches(
  url: string,
  input: {
    range: ListRange
    filters: WorkflowFilters
    search: SearchScope | null
    cap: number
    scan?: number | null
  },
  settings: ReadSettings,
): Promise<BulkMatches> {
  if (!Number.isInteger(input.cap) || input.cap < 1) {
    throw new RangeError('the selection cap must be a positive whole number')
  }
  return read(url, settings, async (session, schemaVersion): Promise<BulkMatches> => {
    const ids = new Set<string>()
    let after: Cursor | null = null
    while (ids.size <= input.cap) {
      const scan = input.scan ?? null
      const limit =
        scan === null ? Math.min(bulkReadChunk, input.cap + 1 - ids.size) : input.cap + 1
      const query = listWorkflowsQuery(input.range, after, limit, input.filters, input.search, scan)
      const rows = await session.rows<ListRow>(query.statement, query.values)
      for (const row of rows) {
        ids.add(row.workflow_uuid)
      }
      const last = rows.at(-1)
      if (rows.length < limit || last === undefined) {
        break
      }
      after = {
        createdAt: milliseconds('created_at', last.created_at),
        workflowId: last.workflow_uuid,
      }
    }
    if (ids.size > input.cap) {
      return { schemaVersion, targets: [], overCap: true }
    }
    return {
      schemaVersion,
      targets: await targetsIn(session, [...ids]),
      overCap: false,
    }
  })
}

export const restartStepCap = 10_000

export type StoredStep = { id: number; name: string }

export type RestartContext =
  | { found: false; schemaVersion: number }
  | {
      found: true
      schemaVersion: number
      workflow: { id: string; status: string; updatedAt: string }
      steps: StoredStep[]
      stepsTruncated: boolean
      startStepStored: boolean | null
    }

export async function readRestartContext(
  url: string,
  input: { workflowId: string; withSteps: boolean; startStep: number | null },
  settings: ReadSettings,
): Promise<RestartContext> {
  return read(url, settings, async (session, schemaVersion): Promise<RestartContext> => {
    const own = workflowForRestartQuery(input.workflowId)
    const [row] = await session.rows<{ workflow_uuid: string; status: string; updated_at: string }>(
      own.statement,
      own.values,
    )
    if (row === undefined) {
      return { found: false, schemaVersion }
    }
    const workflow = { id: row.workflow_uuid, status: row.status, updatedAt: row.updated_at }
    let steps: StoredStep[] = []
    let stepsTruncated = false
    if (input.withSteps) {
      const query = storedStepsQuery(input.workflowId, restartStepCap + 1)
      const rows = await session.rows<{ function_id: number; function_name: string }>(
        query.statement,
        query.values,
      )
      stepsTruncated = rows.length > restartStepCap
      steps = rows
        .slice(0, restartStepCap)
        .map((step) => ({ id: step.function_id, name: step.function_name }))
    }
    let startStepStored: boolean | null = null
    if (input.startStep !== null) {
      const query = storedStepExistsQuery(input.workflowId, input.startStep)
      startStepStored = (await session.rows(query.statement, query.values)).length > 0
    }
    return { found: true, schemaVersion, workflow, steps, stepsTruncated, startStepStored }
  })
}

// Actions start at schema 126 (see actions/availability.ts); below it a fork is refused, so its queue list is not read.
const forkQueuesSince = 126

export type ForkContext =
  | { found: false; schemaVersion: number }
  | {
      found: true
      schemaVersion: number
      workflow: {
        id: string
        status: string
        updatedAt: string
        name: string
        queue: string | null
        applicationName: string | null
        applicationVersion: string | null
      }
      steps: StoredStep[]
      stepsTruncated: boolean
      startStepStored: boolean | null
      queues: string[]
      queuesTruncated: boolean
    }

export async function readForkContext(
  url: string,
  input: { workflowId: string; withSteps: boolean; startStep: number | null },
  settings: ReadSettings,
): Promise<ForkContext> {
  return read(url, settings, async (session, schemaVersion): Promise<ForkContext> => {
    const own = workflowForForkQuery(input.workflowId)
    const [row] = await session.rows<{
      workflow_uuid: string
      status: string
      updated_at: string
      name: string
      queue_name: string | null
      application_name: string | null
      application_version: string | null
    }>(own.statement, own.values)
    if (row === undefined) {
      return { found: false, schemaVersion }
    }
    const workflow = {
      id: row.workflow_uuid,
      status: row.status,
      updatedAt: row.updated_at,
      name: row.name,
      queue: row.queue_name,
      applicationName: row.application_name,
      applicationVersion: row.application_version,
    }
    let steps: StoredStep[] = []
    let stepsTruncated = false
    if (input.withSteps) {
      const query = storedStepsQuery(input.workflowId, restartStepCap + 1)
      const rows = await session.rows<{ function_id: number; function_name: string }>(
        query.statement,
        query.values,
      )
      stepsTruncated = rows.length > restartStepCap
      steps = rows
        .slice(0, restartStepCap)
        .map((step) => ({ id: step.function_id, name: step.function_name }))
    }
    let startStepStored: boolean | null = null
    if (input.startStep !== null) {
      const query = storedStepExistsQuery(input.workflowId, input.startStep)
      startStepStored = (await session.rows(query.statement, query.values)).length > 0
    }
    let queues: string[] = []
    let queuesTruncated = false
    if (input.withSteps && schemaVersion >= forkQueuesSince) {
      const query = registeredQueuesQuery(forkQueueCap + 1)
      const rows = await session.rows<{ name: string }>(query.statement, query.values)
      queuesTruncated = rows.length > forkQueueCap
      queues = rows.slice(0, forkQueueCap).map((row) => row.name)
    }
    return {
      found: true,
      schemaVersion,
      workflow,
      steps,
      stepsTruncated,
      startStepStored,
      queues,
      queuesTruncated,
    }
  })
}

export type EnqueueContext = {
  schemaVersion: number
  queues: string[]
  queuesTruncated: boolean
}

export async function readEnqueueContext(
  url: string,
  settings: ReadSettings,
): Promise<EnqueueContext> {
  return read(url, settings, async (session, schemaVersion): Promise<EnqueueContext> => {
    if (schemaVersion < forkQueuesSince) {
      return { schemaVersion, queues: [], queuesTruncated: false }
    }
    const query = registeredQueuesQuery(forkQueueCap + 1)
    const rows = await session.rows<{ name: string }>(query.statement, query.values)
    return {
      schemaVersion,
      queues: rows.slice(0, forkQueueCap).map((row) => row.name),
      queuesTruncated: rows.length > forkQueueCap,
    }
  })
}

export type QueueCaps = { queues: number; depthScan: number }
export const defaultQueueCaps: QueueCaps = { queues: queueCap, depthScan: queueDepthScanCap }

export async function readQueues(
  url: string,
  settings: ReadSettings,
  caps: QueueCaps = defaultQueueCaps,
): Promise<QueueList> {
  return read(url, settings, async (session, schemaVersion): Promise<QueueList> => {
    const configQuery = queuesQuery(caps.queues + 1)
    const page = await session.rows<QueueConfigRow>(configQuery.statement, configQuery.values)
    const configs = page.slice(0, caps.queues)
    const depthQuery = queueDepthQuery(caps.depthScan)
    const depths = await session.rows<QueueDepthRow>(depthQuery.statement, depthQuery.values)
    const loaded = new Set(configs.map((row) => row.name))
    const missing = [...new Set(depths.map((row) => row.queue_name))]
      .filter((name) => !loaded.has(name))
      .sort()
    const unverified = new Set<string>()
    if (missing.length > 0 && page.length > caps.queues) {
      const looked = missing.slice(0, caps.queues)
      for (const name of missing.slice(caps.queues)) {
        unverified.add(name)
      }
      const byName = queuesByNameQuery(looked, caps.queues)
      configs.push(...(await session.rows<QueueConfigRow>(byName.statement, byName.values)))
    }
    const { queues, depthCapped } = summarizeQueues(configs, depths, caps.depthScan, unverified)
    return { queues, capped: page.length > caps.queues, depthCapped, schemaVersion }
  })
}

export const queueWaitingCap = countCap

export type QueueWaiting = {
  schemaVersion: number
  registered: boolean
  application: string | null
  enqueued: number
  pending: number
  capped: boolean
}

export async function readQueueWaiting(
  url: string,
  name: string,
  settings: ReadSettings,
  cap: number = queueWaitingCap,
): Promise<QueueWaiting> {
  return read(url, settings, async (session, schemaVersion): Promise<QueueWaiting> => {
    const configQuery = queueConfigQuery(name)
    const [config] = await session.rows<QueueConfigRow>(configQuery.statement, configQuery.values)
    const waitingQuery = queueWaitingQuery(name, cap)
    const rows = await session.rows<{ status: string; total: number }>(
      waitingQuery.statement,
      waitingQuery.values,
    )
    const counted = (status: string) => rows.find((row) => row.status === status)?.total ?? 0
    const enqueued = counted('ENQUEUED')
    const pending = counted('PENDING')
    return {
      schemaVersion,
      registered: config !== undefined,
      application: config?.application_name ?? null,
      enqueued,
      pending,
      capped: enqueued + pending > cap,
    }
  })
}

export type StatusCount = { status: string; count: number }
export type QueueCount = { queue: string; count: number }
export type OverviewScan = { rows: number; cut: boolean; since: number | null }
export type OverviewCounts = {
  statuses: StatusCount[]
  queues: QueueCount[]
  queuesTruncated: boolean
  scan: OverviewScan
}

export type BucketCoverage = 'read' | 'partial' | 'not-read'
export type RateBucket = {
  startMs: number
  started: number
  succeeded: number
  failed: number
  coverage: BucketCoverage
}
export type OverviewRates = { bucketMs: number; buckets: RateBucket[]; scan: OverviewScan }

export type QueueWait = {
  queue: string
  samples: number
  p50Ms: number
  p95Ms: number
  maxMs: number
}
export type OverviewQueueWait = { queues: QueueWait[]; truncated: boolean; scan: OverviewScan }

export type OldestEnqueued = {
  id: string
  name: string
  queue: string
  createdAt: number
}

export type NameDurations = {
  name: string
  samples: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
}
export type OverviewDurations = {
  names: NameDurations[]
  truncated: boolean
  scan: OverviewScan
}

function required<T>(column: string, value: T | null): T {
  if (value === null) {
    throw new DatabaseFailure(`${column} is empty in a row the overview needs it in`)
  }
  return value
}

function limited<T>(rows: T[]): { shown: T[]; truncated: boolean } {
  return { shown: rows.slice(0, overviewLimit), truncated: rows.length > overviewLimit }
}

export function rateBucketWidthMs(range: TimeRange): number {
  return Math.ceil((range.toMs - range.fromMs) / rateBucketCount)
}

async function overviewScanIn(
  session: ReadOnlySession,
  range: TimeRange,
  scan: number,
  knownWhole = false,
): Promise<OverviewScan> {
  if (knownWhole) {
    return { rows: scan, cut: false, since: null }
  }
  const probe = await scanProbeIn(session, range, scan)
  return { rows: scan, ...probe }
}

async function countsIn(
  session: ReadOnlySession,
  range: TimeRange,
  scan: number,
): Promise<OverviewCounts> {
  const query = overviewCountsQuery(range, overviewLimit + 1, scan)
  const rows = await session.rows<{
    kind: 'status' | 'queue'
    label: string | null
    total: number
  }>(query.statement, query.values)
  const statuses = rows.filter((row) => row.kind === 'status')
  const queues = limited(rows.filter((row) => row.kind === 'queue'))
  const read = statuses.reduce((sum, row) => sum + row.total, 0)
  return {
    statuses: statuses.map((row) => ({
      status: required('status', row.label),
      count: row.total,
    })),
    queues: queues.shown.map((row) => ({
      queue: required('queue_name', row.label),
      count: row.total,
    })),
    queuesTruncated: queues.truncated,
    scan: await overviewScanIn(session, range, scan, read < scan),
  }
}

async function ratesIn(
  session: ReadOnlySession,
  range: TimeRange,
  scan: number,
): Promise<OverviewRates> {
  const bucketMs = rateBucketWidthMs(range)
  const query = rateBucketsQuery(range, bucketMs, scan)
  const rows = await session.rows<{
    bucket: number
    kind: 'started' | 'succeeded' | 'failed'
    total: number
  }>(query.statement, query.values)
  const buckets: RateBucket[] = Array.from({ length: rateBucketCount }, (_, i) => ({
    startMs: range.fromMs + i * bucketMs,
    started: 0,
    succeeded: 0,
    failed: 0,
    coverage: 'read',
  }))
  for (const row of rows) {
    const bucket = buckets[row.bucket]
    if (bucket === undefined) {
      throw new DatabaseFailure(
        `a rate bucket ${row.bucket} is outside 0 to ${rateBucketCount - 1}`,
      )
    }
    bucket[row.kind] = row.total
  }
  const readScan = await overviewScanIn(session, range, scan)
  if (readScan.since !== null) {
    for (const bucket of buckets) {
      if (bucket.startMs + bucketMs <= readScan.since) {
        bucket.coverage = 'not-read'
      } else if (bucket.startMs < readScan.since) {
        bucket.coverage = 'partial'
      }
    }
  }
  return { bucketMs, buckets, scan: readScan }
}

async function queueWaitIn(
  session: ReadOnlySession,
  range: TimeRange,
  scan: number,
): Promise<OverviewQueueWait> {
  const query = queueWaitQuery(range, overviewLimit + 1, scan)
  const rows = limited(
    await session.rows<{
      queue_name: string
      samples: number
      p50_ms: string
      p95_ms: string
      max_ms: string
    }>(query.statement, query.values),
  )
  return {
    queues: rows.shown.map((row) => ({
      queue: row.queue_name,
      samples: row.samples,
      p50Ms: milliseconds('the median queue wait', row.p50_ms),
      p95Ms: milliseconds('the 95th percentile queue wait', row.p95_ms),
      maxMs: milliseconds('the longest queue wait', row.max_ms),
    })),
    truncated: rows.truncated,
    scan: await overviewScanIn(session, range, scan),
  }
}

async function oldestEnqueuedIn(session: ReadOnlySession): Promise<OldestEnqueued | null> {
  const query = oldestEnqueuedQuery()
  const [row] = await session.rows<{
    workflow_uuid: string
    name: string | null
    queue_name: string | null
    created_at: string
  }>(query.statement, query.values)
  if (row === undefined) {
    return null
  }
  return {
    id: row.workflow_uuid,
    name: required('name', row.name),
    queue: required('queue_name', row.queue_name),
    createdAt: milliseconds('created_at', row.created_at),
  }
}

async function durationsIn(
  session: ReadOnlySession,
  range: TimeRange,
  scan: number,
): Promise<OverviewDurations> {
  const query = durationsByNameQuery(range, overviewLimit + 1, scan)
  const rows = limited(
    await session.rows<{
      name: string | null
      samples: number
      p50_ms: string
      p95_ms: string
      p99_ms: string
      max_ms: string
    }>(query.statement, query.values),
  )
  return {
    names: rows.shown.map((row) => ({
      name: required('name', row.name),
      samples: row.samples,
      p50Ms: milliseconds('the median duration', row.p50_ms),
      p95Ms: milliseconds('the 95th percentile duration', row.p95_ms),
      p99Ms: milliseconds('the 99th percentile duration', row.p99_ms),
      maxMs: milliseconds('the longest duration', row.max_ms),
    })),
    truncated: rows.truncated,
    scan: await overviewScanIn(session, range, scan),
  }
}

export function readOverviewCounts(
  url: string,
  range: TimeRange,
  scan: number,
  settings: ReadSettings,
): Promise<OverviewCounts> {
  return read(url, settings, (session) => countsIn(session, range, scan))
}

export function readRates(
  url: string,
  range: TimeRange,
  scan: number,
  settings: ReadSettings,
): Promise<OverviewRates> {
  return read(url, settings, (session) => ratesIn(session, range, scan))
}

export function readQueueWait(
  url: string,
  range: TimeRange,
  scan: number,
  settings: ReadSettings,
): Promise<OverviewQueueWait> {
  return read(url, settings, (session) => queueWaitIn(session, range, scan))
}

export function readOldestEnqueued(
  url: string,
  settings: ReadSettings,
): Promise<OldestEnqueued | null> {
  return read(url, settings, (session) => oldestEnqueuedIn(session))
}

export function readDurations(
  url: string,
  range: TimeRange,
  scan: number,
  settings: ReadSettings,
): Promise<OverviewDurations> {
  return read(url, settings, (session) => durationsIn(session, range, scan))
}

export type CommunicationTotals = {
  events: number
  history: number
  streams: number
  notifications: number
}

export type EventEntry = { key: string; value: PayloadPart }
export type HistoryEntry = { step: number; key: string; value: PayloadPart }
export type StreamEntry = { key: string; values: number; closed: boolean }
export type StreamValueEntry = { offset: number; closing: boolean; value: PayloadPart }
export type NotificationEntry = {
  id: string
  topic: string | null
  consumed: boolean
  consumedByStep: number | null
  createdAt: number
  message: PayloadPart
}

export type CommunicationPage<Item, Position> = { items: Item[]; next: Position | null }

export type WorkflowCommunication = {
  totals: CommunicationTotals
  events: CommunicationPage<EventEntry, string>
  history: CommunicationPage<HistoryEntry, HistoryPosition>
  streams: CommunicationPage<StreamEntry, string>
  notifications: CommunicationPage<NotificationEntry, NotificationPosition>
}

export type CommunicationRequest =
  | { section: 'events'; after: string | null }
  | { section: 'history'; after: HistoryPosition | null }
  | { section: 'streams'; after: string | null }
  | { section: 'notifications'; after: NotificationPosition | null }

export type CommunicationMore =
  | { section: 'events'; page: CommunicationPage<EventEntry, string> }
  | { section: 'history'; page: CommunicationPage<HistoryEntry, HistoryPosition> }
  | { section: 'streams'; page: CommunicationPage<StreamEntry, string> }
  | { section: 'notifications'; page: CommunicationPage<NotificationEntry, NotificationPosition> }

// Both SDKs store a notification sent without a topic under this name.
const nullTopic = '__null__topic__'

type ValueColumns = {
  serialization: string | null
  value_bytes: number
  value_text: string | null
}

function partOf(row: ValueColumns): PayloadPart {
  return describePayload({
    serialization: row.serialization,
    bytes: row.value_bytes,
    text: row.value_text,
  })
}

function paged<Row, Item, Position>(
  rows: Row[],
  item: (row: Row) => Item,
  position: (item: Item) => Position,
): CommunicationPage<Item, Position> {
  const items = rows.slice(0, communicationPageSize).map(item)
  const last = items.at(-1)
  return {
    items,
    next: rows.length > communicationPageSize && last !== undefined ? position(last) : null,
  }
}

const inlineValueLimits: ValueLimits = {
  formats: jsonSerializations,
  limitBytes: inlinePayloadLimitBytes,
}

const loadedValueLimits: ValueLimits = {
  formats: jsonSerializations,
  limitBytes: maxLoadedPayloadBytes,
}

async function eventsIn(session: ReadOnlySession, workflowId: string, after: string | null) {
  const query = eventsQuery(workflowId, after, inlineValueLimits)
  const rows = await session.rows<ValueColumns & { key: string }>(query.statement, query.values)
  return paged(
    rows,
    (row): EventEntry => ({ key: row.key, value: partOf(row) }),
    (item) => item.key,
  )
}

async function historyIn(
  session: ReadOnlySession,
  workflowId: string,
  after: HistoryPosition | null,
) {
  const query = historyQuery(workflowId, after, inlineValueLimits)
  const rows = await session.rows<ValueColumns & { function_id: number; key: string }>(
    query.statement,
    query.values,
  )
  return paged(
    rows,
    (row): HistoryEntry => ({ step: row.function_id, key: row.key, value: partOf(row) }),
    (item) => ({ step: item.step, key: item.key }),
  )
}

async function streamKeysIn(session: ReadOnlySession, workflowId: string, after: string | null) {
  const query = streamKeysQuery(workflowId, after)
  const rows = await session.rows<{ key: string; value_count: number; closed: boolean }>(
    query.statement,
    query.values,
  )
  return paged(
    rows,
    (row): StreamEntry => ({ key: row.key, values: row.value_count, closed: row.closed }),
    (item) => item.key,
  )
}

async function notificationsIn(
  session: ReadOnlySession,
  workflowId: string,
  after: NotificationPosition | null,
) {
  const query = notificationsQuery(workflowId, after, inlineValueLimits)
  const rows = await session.rows<
    ValueColumns & {
      message_uuid: string
      topic: string | null
      consumed: boolean
      consumed_by_function_id: number | null
      created_at_epoch_ms: string
    }
  >(query.statement, query.values)
  return paged(
    rows,
    (row): NotificationEntry => ({
      id: row.message_uuid,
      topic: row.topic === nullTopic ? null : row.topic,
      consumed: row.consumed,
      consumedByStep: row.consumed_by_function_id,
      createdAt: milliseconds('created_at_epoch_ms', row.created_at_epoch_ms),
      message: partOf(row),
    }),
    (item) => ({ createdAt: item.createdAt, id: item.id }),
  )
}

export async function readWorkflowCommunication(
  url: string,
  workflowId: string,
  settings: ReadSettings,
): Promise<WorkflowCommunication> {
  return read(url, settings, async (session) => {
    const query = communicationTotalsQuery(workflowId)
    const [totals] = await session.rows<CommunicationTotals>(query.statement, query.values)
    if (totals === undefined) {
      throw new DatabaseFailure('the events and streams count query returned no row')
    }
    return {
      totals: {
        events: totals.events,
        history: totals.history,
        streams: totals.streams,
        notifications: totals.notifications,
      },
      events: await eventsIn(session, workflowId, null),
      history: await historyIn(session, workflowId, null),
      streams: await streamKeysIn(session, workflowId, null),
      notifications: await notificationsIn(session, workflowId, null),
    }
  })
}

export async function readCommunicationPage(
  url: string,
  workflowId: string,
  request: CommunicationRequest,
  settings: ReadSettings,
): Promise<CommunicationMore> {
  return read(url, settings, async (session): Promise<CommunicationMore> => {
    switch (request.section) {
      case 'events':
        return { section: 'events', page: await eventsIn(session, workflowId, request.after) }
      case 'history':
        return { section: 'history', page: await historyIn(session, workflowId, request.after) }
      case 'streams':
        return { section: 'streams', page: await streamKeysIn(session, workflowId, request.after) }
      case 'notifications':
        return {
          section: 'notifications',
          page: await notificationsIn(session, workflowId, request.after),
        }
    }
  })
}

export async function readStreamValues(
  url: string,
  workflowId: string,
  key: string,
  afterOffset: number,
  settings: ReadSettings,
): Promise<CommunicationPage<StreamValueEntry, number>> {
  return read(url, settings, async (session) => {
    const query = streamValuesQuery(workflowId, key, afterOffset, inlineValueLimits)
    const rows = await session.rows<ValueColumns & { value_offset: number; closing: boolean }>(
      query.statement,
      query.values,
    )
    return paged(
      rows,
      (row): StreamValueEntry => ({
        offset: row.value_offset,
        closing: row.closing,
        value: partOf(row),
      }),
      (item) => item.offset,
    )
  })
}

export async function readCommunicationValue(
  url: string,
  workflowId: string,
  target: ValueTarget,
  settings: ReadSettings,
): Promise<PayloadPart | null> {
  return read(url, settings, async (session) => {
    const query = valueBodyQuery(workflowId, target, loadedValueLimits)
    const [row] = await session.rows<ValueColumns>(query.statement, query.values)
    return row === undefined ? null : partOf(row)
  })
}

export async function readIndexCoverage(
  url: string,
  settings: OneShotReadSettings,
): Promise<CatalogCoverage> {
  const query = workflowIndexesQuery(dbosSchema, indexTable)
  const rows = await read(url, settings, (session) =>
    session.rows<CatalogIndex>(query.statement, query.values),
  )
  return recognizeCatalog(rows)
}

export type { HistoryPosition, NotificationPosition, PayloadPart, PayloadSide, ValueTarget }
export { communicationPageSize, inlinePayloadLimitBytes }

export type WorkflowPayloads = {
  status: string
  serialization: string | null
  input: PayloadPart
  output: PayloadPart
}

export type PayloadBody = { status: string; serialization: string | null; part: PayloadPart }

type PayloadsRow = {
  status: string
  serialization: string | null
  input_bytes: number | null
  input: string | null
  output_bytes: number | null
  output: string | null
}

type BodyRow = {
  status: string
  serialization: string | null
  body_bytes: number | null
  body: string | null
}

export async function readWorkflowPayloads(
  url: string,
  workflowId: string,
  settings: ReadSettings,
): Promise<WorkflowPayloads | null> {
  return read(url, settings, async (session) => {
    const query = workflowPayloadsQuery(workflowId, jsonSerializations)
    const [row] = await session.rows<PayloadsRow>(query.statement, query.values)
    if (row === undefined) {
      return null
    }
    return {
      status: row.status,
      serialization: row.serialization,
      input: describePayload({
        serialization: row.serialization,
        bytes: row.input_bytes,
        text: row.input,
      }),
      output: describePayload({
        serialization: row.serialization,
        bytes: row.output_bytes,
        text: row.output,
      }),
    }
  })
}

export async function readPayloadBody(
  url: string,
  workflowId: string,
  side: PayloadSide,
  settings: ReadSettings,
): Promise<PayloadBody | null> {
  return read(url, settings, async (session) => {
    const query = payloadBodyQuery(workflowId, side, maxLoadedPayloadBytes, jsonSerializations)
    const [row] = await session.rows<BodyRow>(query.statement, query.values)
    if (row === undefined) {
      return null
    }
    return {
      status: row.status,
      serialization: row.serialization,
      part: describePayload({
        serialization: row.serialization,
        bytes: row.body_bytes,
        text: row.body,
      }),
    }
  })
}

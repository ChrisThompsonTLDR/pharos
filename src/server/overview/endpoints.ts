import { createHash } from 'node:crypto'
import { activeReadTarget, type ConnectionDeps } from '../connections/endpoints'
import {
  describeFailure,
  PoolBusyError,
  QueryTimeoutError,
  UnsupportedSchemaVersionError,
} from '../dbos/errors'
import {
  InvalidRangeError,
  parseRange,
  type RangePreset,
  type RangeRequest,
  resolveRange,
  type TimeRange,
} from '../dbos/range'
import {
  type OldestEnqueued,
  type OverviewCounts,
  type OverviewDurations,
  type OverviewQueueWait,
  type OverviewRates,
  type ReadSettings,
  readDurations,
  readOldestEnqueued,
  readOverviewCounts,
  readQueueWait,
  readRates,
} from '../dbos/read'
import { overviewCache } from './cache'
import { overviewConcurrency, overviewLimiter } from './limiter'

export const panels = ['counts', 'rates', 'queue-wait', 'oldest-enqueued', 'durations'] as const
export type Panel = (typeof panels)[number]

export const panelDefaultRange: Record<Panel, RangePreset> = {
  counts: '24h',
  'oldest-enqueued': '24h',
  rates: '1h',
  'queue-wait': '1h',
  durations: '1h',
}

export type PanelData = {
  counts: OverviewCounts
  rates: OverviewRates
  'queue-wait': OverviewQueueWait
  'oldest-enqueued': { oldest: OldestEnqueued | null }
  durations: OverviewDurations
}

export type OverviewDeps = ConnectionDeps & { pollOverviewSeconds: number }

export type PanelResponse<P extends Panel = Panel> = {
  panel: P
  asOfMs: number
  range: TimeRange
  rangeLabel: string
  refreshSeconds: number
  cache: 'hit' | 'miss'
  data: PanelData[P]
}

export type OverviewFailure = {
  error:
    | 'bad_request'
    | 'not_found'
    | 'no_active_connection'
    | 'connection_unusable'
    | 'unsupported_schema_version'
    | 'query_timeout'
    | 'pool_busy'
    | 'database_unreachable'
  message: string
}

function refuse(status: number, error: OverviewFailure['error'], message: string): Response {
  const body: OverviewFailure = { error, message }
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function isPanel(name: string): name is Panel {
  return (panels as readonly string[]).includes(name)
}

export const panelReaders: {
  [P in Panel]: (
    url: string,
    range: TimeRange,
    scan: number,
    settings: ReadSettings,
  ) => Promise<PanelData[P]>
} = {
  counts: readOverviewCounts,
  rates: readRates,
  'queue-wait': readQueueWait,
  'oldest-enqueued': async (url, _range, _scan, settings) => ({
    oldest: await readOldestEnqueued(url, settings),
  }),
  durations: readDurations,
}

function rangeKey(panel: Panel, request: RangeRequest): string {
  if (panel === 'oldest-enqueued') {
    return 'in-flight'
  }
  return request.kind === 'preset' ? request.preset : `${request.fromMs}-${request.toMs}`
}

export function describeRange(panel: Panel, request: RangeRequest): string {
  if (panel === 'oldest-enqueued') {
    return 'among every workflow still enqueued'
  }
  if (request.kind === 'custom') {
    return 'in the chosen range'
  }
  switch (request.preset) {
    case '1h':
      return 'in the last hour'
    case '24h':
      return 'in the last 24 hours'
    case '7d':
      return 'in the last 7 days'
  }
}

export async function panelEndpoint(
  deps: OverviewDeps,
  request: Request,
  name: string,
): Promise<Response> {
  if (!isPanel(name)) {
    return refuse(404, 'not_found', `there is no overview panel named ${name}`)
  }
  const panel: Panel = name
  const params = new URL(request.url).searchParams
  let requested: RangeRequest
  try {
    requested = parseRange({
      range: params.get('range') ?? panelDefaultRange[panel],
      from: params.get('from') ?? undefined,
      to: params.get('to') ?? undefined,
    })
  } catch (error) {
    if (error instanceof InvalidRangeError) {
      return refuse(400, 'bad_request', error.message)
    }
    throw error
  }
  const target = await activeReadTarget(deps, request)
  if (target.state === 'none') {
    return refuse(409, 'no_active_connection', 'no DBOS connection is active')
  }
  if (target.state === 'unusable') {
    return refuse(409, 'connection_unusable', target.message)
  }
  const settings: ReadSettings = {
    statementTimeoutMs: deps.statementTimeoutMs,
    poolSize: deps.poolSize,
  }
  const digest = createHash('sha256').update(target.readUrl).digest('hex')
  const key = `${digest}|${panel}|${rangeKey(panel, requested)}|${deps.scanRows}`
  try {
    const { value, hit } = await overviewCache.get(key, async () => {
      const asOfMs = Date.now()
      const range = resolveRange(requested, asOfMs)
      const data = await overviewLimiter.run<PanelData[Panel]>(
        digest,
        overviewConcurrency(deps.poolSize),
        () => panelReaders[panel](target.readUrl, range, deps.scanRows, settings),
      )
      return { asOfMs, range, data }
    })
    const body: PanelResponse = {
      panel,
      asOfMs: value.asOfMs,
      range: value.range,
      rangeLabel: describeRange(panel, requested),
      refreshSeconds: deps.pollOverviewSeconds,
      cache: hit ? 'hit' : 'miss',
      data: value.data,
    }
    return Response.json(body, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    if (error instanceof QueryTimeoutError) {
      return refuse(504, 'query_timeout', error.message)
    }
    if (error instanceof PoolBusyError) {
      return refuse(503, 'pool_busy', error.message)
    }
    if (error instanceof UnsupportedSchemaVersionError) {
      return refuse(409, 'unsupported_schema_version', error.message)
    }
    console.error(`the overview panel ${panel} could not be read`, error)
    return refuse(502, 'database_unreachable', describeFailure(error))
  }
}

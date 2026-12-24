import { activeReadTarget, type ConnectionDeps } from '../connections/endpoints'
import {
  describeFailure,
  PoolBusyError,
  QueryTimeoutError,
  UnsupportedSchemaVersionError,
} from '../dbos/errors'
import { listSchedules, type ScheduleSummary } from '../dbos/read'

export type ScheduleListResponse = {
  asOfMs: number
  refreshSeconds: number
  schedules: ScheduleSummary[]
  capped: boolean
  schemaVersion: number
}

export type ScheduleListFailure = {
  error:
    | 'no_active_connection'
    | 'connection_unusable'
    | 'unsupported_schema_version'
    | 'query_timeout'
    | 'pool_busy'
    | 'database_unreachable'
  message: string
}

function json(status: number, body: ScheduleListResponse | ScheduleListFailure): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function refuse(status: number, error: ScheduleListFailure['error'], message: string): Response {
  return json(status, { error, message })
}

export async function listEndpoint(deps: ConnectionDeps, request: Request): Promise<Response> {
  const target = await activeReadTarget(deps, request)
  if (target.state === 'none') {
    return refuse(409, 'no_active_connection', 'no DBOS connection is active')
  }
  if (target.state === 'unusable') {
    return refuse(409, 'connection_unusable', target.message)
  }
  try {
    const list = await listSchedules(target.readUrl, {
      statementTimeoutMs: deps.statementTimeoutMs,
      poolSize: deps.poolSize,
    })
    return json(200, {
      asOfMs: Date.now(),
      refreshSeconds: deps.pollOverviewSeconds,
      schedules: list.schedules,
      capped: list.capped,
      schemaVersion: list.schemaVersion,
    })
  } catch (error) {
    if (error instanceof QueryTimeoutError) {
      return refuse(
        504,
        'query_timeout',
        `The query ran past the ${error.timeoutMs / 1000} second limit and was stopped. Try again in a moment.`,
      )
    }
    if (error instanceof PoolBusyError) {
      return refuse(503, 'pool_busy', error.message)
    }
    if (error instanceof UnsupportedSchemaVersionError) {
      return refuse(409, 'unsupported_schema_version', error.message)
    }
    console.error('the schedules could not be read', error)
    return refuse(502, 'database_unreachable', describeFailure(error))
  }
}

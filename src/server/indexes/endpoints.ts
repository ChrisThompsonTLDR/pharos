import { activeReadTarget, type ConnectionDeps } from '../connections/endpoints'
import {
  describeFailure,
  PoolBusyError,
  QueryTimeoutError,
  UnsupportedSchemaVersionError,
} from '../dbos/errors'
import type { IndexCoverage } from '../dbos/indexRecipes'
import type { WorkflowListFailure } from '../workflows/endpoints'
import { type CoverageReading, indexCoverage } from './coverage'

export type IndexRecheckResponse = {
  coverage: IndexCoverage
  checkedAtMs: number
  recheckSeconds: number
}

function json(status: number, body: IndexRecheckResponse | WorkflowListFailure): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function refuse(status: number, error: WorkflowListFailure['error'], message: string): Response {
  return json(status, { error, message })
}

export function settingsOf(deps: ConnectionDeps) {
  return { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
}

export function recheckMsOf(deps: ConnectionDeps): number {
  return deps.indexRecheckSeconds * 1000
}

export async function recheckEndpoint(deps: ConnectionDeps, request: Request): Promise<Response> {
  const target = await activeReadTarget(deps, request)
  if (target.state === 'none') {
    return refuse(409, 'no_active_connection', 'no DBOS connection is active')
  }
  if (target.state === 'unusable') {
    return refuse(409, 'connection_unusable', target.message)
  }
  try {
    const reading: CoverageReading = await indexCoverage.refresh(target.readUrl, settingsOf(deps))
    return json(200, {
      coverage: reading.coverage,
      checkedAtMs: reading.checkedAtMs,
      recheckSeconds: deps.indexRecheckSeconds,
    })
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
    console.error('the index catalog could not be read', error)
    return refuse(502, 'database_unreachable', describeFailure(error))
  }
}

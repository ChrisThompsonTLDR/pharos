import { activeReadTarget, type ConnectionDeps } from '../connections/endpoints'
import {
  describeFailure,
  PoolBusyError,
  QueryTimeoutError,
  UnsupportedSchemaVersionError,
} from '../dbos/errors'
import { type ExecutorsView, readExecutors } from '../dbos/read'
import type { WorkflowListFailure } from '../workflows/endpoints'

export type ExecutorsResponse = ExecutorsView & { pollSeconds: number }

export type ExecutorsFailure = WorkflowListFailure

function json(status: number, body: ExecutorsResponse | ExecutorsFailure): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function refuse(status: number, error: ExecutorsFailure['error'], message: string): Response {
  return json(status, { error, message })
}

export async function executorsEndpoint(deps: ConnectionDeps, request: Request): Promise<Response> {
  const target = await activeReadTarget(deps, request)
  if (target.state === 'none') {
    return refuse(409, 'no_active_connection', 'no DBOS connection is active')
  }
  if (target.state === 'unusable') {
    return refuse(409, 'connection_unusable', target.message)
  }
  try {
    const view = await readExecutors(
      target.readUrl,
      { nowMs: Date.now() },
      { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize },
    )
    return json(200, { ...view, pollSeconds: deps.pollOverviewSeconds })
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
    console.error('the executors could not be read', error)
    return refuse(502, 'database_unreachable', describeFailure(error))
  }
}

import { activeReadTarget } from '../connections/endpoints'
import { maxLoadedPayloadBytes } from '../dbos/limits'
import type { PayloadPart } from '../dbos/payload'
import {
  type CommunicationMore,
  type CommunicationPage,
  communicationPageSize,
  inlinePayloadLimitBytes,
  readCommunicationPage,
  readCommunicationValue,
  readStreamValues,
  readWorkflowCommunication,
  type StreamValueEntry,
  type WorkflowCommunication,
} from '../dbos/read'
import {
  InvalidCommunicationParamError,
  parseCommunicationQuery,
  parseValueTarget,
} from './communicationParams'
import { type DetailDeps, readFailure, refuse, workflowIdOf } from './endpoints'

export type CommunicationLimits = {
  pageSize: number
  inlineLimitBytes: number
  loadLimitBytes: number
}

export type CommunicationResponse =
  | ({ kind: 'first' } & CommunicationLimits & {
        asOfMs: number
        pollSeconds: number
        communication: WorkflowCommunication
      })
  | ({ kind: 'more'; asOfMs: number } & CommunicationMore)
  | {
      kind: 'stream-values'
      asOfMs: number
      key: string
      page: CommunicationPage<StreamValueEntry, number>
    }

export type CommunicationValueResponse = {
  asOfMs: number
  loadLimitBytes: number
  value: PayloadPart
}

function reply(body: CommunicationResponse | CommunicationValueResponse): Response {
  return Response.json(body, { headers: { 'cache-control': 'no-store' } })
}

export async function communicationEndpoint(deps: DetailDeps, request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams
  const workflowId = workflowIdOf(params)
  if (workflowId instanceof Response) {
    return workflowId
  }
  let query: ReturnType<typeof parseCommunicationQuery>
  try {
    query = parseCommunicationQuery(params)
  } catch (error) {
    if (error instanceof InvalidCommunicationParamError) {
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
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  try {
    if (query.kind === 'first') {
      const communication = await readWorkflowCommunication(target.readUrl, workflowId, settings)
      return reply({
        kind: 'first',
        asOfMs: Date.now(),
        pollSeconds: deps.pollDetailSeconds,
        pageSize: communicationPageSize,
        inlineLimitBytes: inlinePayloadLimitBytes,
        loadLimitBytes: maxLoadedPayloadBytes,
        communication,
      })
    }
    if (query.kind === 'more') {
      const more = await readCommunicationPage(target.readUrl, workflowId, query.request, settings)
      return reply({ kind: 'more', asOfMs: Date.now(), ...more })
    }
    const page = await readStreamValues(
      target.readUrl,
      workflowId,
      query.key,
      query.after,
      settings,
    )
    return reply({ kind: 'stream-values', asOfMs: Date.now(), key: query.key, page })
  } catch (error) {
    return readFailure('the workflow events and streams', error)
  }
}

export async function communicationValueEndpoint(
  deps: DetailDeps,
  request: Request,
): Promise<Response> {
  const params = new URL(request.url).searchParams
  const workflowId = workflowIdOf(params)
  if (workflowId instanceof Response) {
    return workflowId
  }
  let wanted: ReturnType<typeof parseValueTarget>
  try {
    wanted = parseValueTarget(params)
  } catch (error) {
    if (error instanceof InvalidCommunicationParamError) {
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
  const settings = { statementTimeoutMs: deps.statementTimeoutMs, poolSize: deps.poolSize }
  try {
    const value = await readCommunicationValue(target.readUrl, workflowId, wanted, settings)
    if (value === null) {
      return refuse(404, 'not_found', 'This value no longer exists in the DBOS database.')
    }
    return reply({ asOfMs: Date.now(), loadLimitBytes: maxLoadedPayloadBytes, value })
  } catch (error) {
    return readFailure('the stored value', error)
  }
}

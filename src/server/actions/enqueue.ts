import { principalFor } from '../auth/gate'
import {
  type ActiveReadTarget,
  activeReadTarget,
  activeWriteTarget,
  type ConnectionDeps,
} from '../connections/endpoints'
import { type EnqueueContext, readEnqueueContext } from '../dbos/read'
import type { AuditParameterValue } from './audit'
import { BadRequest, failureResponse, json } from './cancel'
import { type EnqueueRequest, enqueueThroughClient } from './client'
import { parsePortableArguments } from './portable'
import { reservedQueuePrefix } from './queueParameters'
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

export type EnqueueContextView = EnqueueContext

export type EnqueueOutcome = {
  outcome: 'succeeded'
  action: 'enqueue'
  newWorkflowId: string
  workflowName: string
  queueName: string
  applicationVersion: string | null
  affected: 1
}

export type EnqueueCommand = {
  requestId: string
  workflowName: string
  queueName: string
  applicationVersion?: string
  positional: unknown[]
  named?: Record<string, unknown>
}

export type EnqueueSeams = StandaloneSeams<EnqueueRequest, string> & {
  readTarget: (deps: ConnectionDeps, request: Request) => Promise<ActiveReadTarget>
}

const realSeams: EnqueueSeams = {
  perform: enqueueThroughClient,
  writeTarget: activeWriteTarget,
  readContext: readEnqueueContext,
  readTarget: activeReadTarget,
}

export function parseEnqueueBody(body: unknown): StandaloneParsed<EnqueueCommand> {
  const fields = objectBody(body)
  const workflowName = requiredName(fields, 'workflowName', maxNameLength)
  const queueName = requiredName(fields, 'queueName', maxNameLength)
  if (queueName.startsWith(reservedQueuePrefix)) {
    throw new BadRequest(
      `queueName must not start with ${reservedQueuePrefix}: those are the internal queues of DBOS, and enqueueing onto one by hand would disturb DBOS itself`,
    )
  }
  const applicationVersion = optionalName(fields, 'applicationVersion', maxNameLength)
  const text = requiredText(fields, 'arguments')
  const { positional, named } = portableBadRequest(() => parsePortableArguments(text))
  const requestId = requestIdOf(fields)
  const expectedCount = expectedCountOf(fields)
  const parameters: Record<string, AuditParameterValue> = {
    workflowName,
    queueName,
    ...(applicationVersion === undefined ? {} : { applicationVersion }),
    serialization: 'portable_json',
    argumentsKind: named === undefined ? 'positional' : 'named',
    argumentCount: named === undefined ? positional.length : Object.keys(named).length,
    argumentChars: text.length,
    requestId,
    expectedCount,
  }
  return {
    command: {
      requestId,
      workflowName,
      queueName,
      ...(applicationVersion === undefined ? {} : { applicationVersion }),
      positional,
      ...(named === undefined ? {} : { named }),
    },
    expectedCount,
    targetIds: [],
    parameters,
  }
}

const spec: StandaloneSpec<EnqueueCommand, EnqueueRequest, string, EnqueueOutcome> = {
  action: 'enqueue',
  unit: 'workflow',
  bindsConnection: true,
  nothingDone: 'Nothing was enqueued.',
  parse: parseEnqueueBody,
  plan: ({ requestId, ...command }) => {
    const newWorkflowId = requestId
    return {
      call: { workflowId: newWorkflowId, ...command },
      targetIds: [newWorkflowId],
      parameters: { newWorkflowId },
      extra: { newWorkflowId },
    }
  },
  succeeded: (command, _plan, newWorkflowId) => ({
    outcome: 'succeeded',
    action: 'enqueue',
    newWorkflowId,
    workflowName: command.workflowName,
    queueName: command.queueName,
    applicationVersion: command.applicationVersion ?? null,
    affected: 1,
  }),
}

export function enqueueEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: EnqueueSeams = realSeams,
): Promise<Response> {
  return runStandalone(deps, request, seams, spec)
}

export async function enqueueContextEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: EnqueueSeams = realSeams,
): Promise<Response> {
  await principalFor(deps, request)
  const target = await seams.readTarget(deps, request)
  if (target.state === 'none') {
    return failureResponse({
      status: 409,
      error: 'no_active_connection',
      message: 'no DBOS connection is active',
    })
  }
  if (target.state === 'unusable') {
    return failureResponse({ status: 409, error: 'connection_unusable', message: target.message })
  }
  const read = await readContextOrRefusal(deps, target.readUrl, (url, settings) =>
    seams.readContext(url, settings, undefined),
  )
  if ('failure' in read) {
    return failureResponse(read.failure)
  }
  return json(200, read.context)
}

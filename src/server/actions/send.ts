import { activeWriteTarget, type ConnectionDeps } from '../connections/endpoints'
import { readEnqueueContext } from '../dbos/read'
import type { AuditParameterValue } from './audit'
import { type SendRequest, sendThroughClient } from './client'
import { parsePortableMessage } from './portable'
import {
  expectedCountOf,
  objectBody,
  optionalName,
  portableBadRequest,
  requestIdOf,
  requiredText,
  runStandalone,
  type StandaloneParsed,
  type StandaloneSeams,
  type StandaloneSpec,
  validDestination,
} from './standalone'

const maxNameLength = 256

export type SendOutcome = {
  outcome: 'succeeded'
  action: 'send'
  destinationId: string
  topic: string | null
  affected: 1
}

export type SendCommand = {
  requestId: string
  destinationId: string
  topic?: string
  message: unknown
}

export type SendSeams = StandaloneSeams<SendRequest, undefined>

const realSeams: SendSeams = {
  perform: async (writeUrl, call, settings) => {
    await sendThroughClient(writeUrl, call, settings)
    return undefined
  },
  writeTarget: activeWriteTarget,
  readContext: readEnqueueContext,
}

export function parseSendBody(body: unknown): StandaloneParsed<SendCommand> {
  const fields = objectBody(body)
  const destinationId = validDestination(fields)
  const topic = optionalName(fields, 'topic', maxNameLength)
  const text = requiredText(fields, 'message')
  const message = portableBadRequest(() => parsePortableMessage(text))
  const requestId = requestIdOf(fields)
  const expectedCount = expectedCountOf(fields)
  const parameters: Record<string, AuditParameterValue> = {
    ...(topic === undefined ? {} : { topic }),
    serialization: 'portable_json',
    messageChars: text.length,
    requestId,
    expectedCount,
  }
  return {
    command: { requestId, destinationId, ...(topic === undefined ? {} : { topic }), message },
    expectedCount,
    targetIds: [destinationId],
    parameters,
  }
}

const spec: StandaloneSpec<SendCommand, SendRequest, undefined, SendOutcome> = {
  action: 'send',
  unit: 'message',
  bindsConnection: true,
  nothingDone: 'Nothing was sent.',
  parse: parseSendBody,
  plan: (command) => ({
    call: {
      destinationId: command.destinationId,
      ...(command.topic === undefined ? {} : { topic: command.topic }),
      message: command.message,
      idempotencyKey: command.requestId,
    },
    targetIds: [command.destinationId],
    parameters: {},
    extra: {},
  }),
  succeeded: (command) => ({
    outcome: 'succeeded',
    action: 'send',
    destinationId: command.destinationId,
    topic: command.topic ?? null,
    affected: 1,
  }),
}

export function sendEndpoint(
  deps: ConnectionDeps,
  request: Request,
  seams: SendSeams = realSeams,
): Promise<Response> {
  return runStandalone(deps, request, seams, spec)
}

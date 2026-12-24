import type {
  CommunicationRequest,
  HistoryPosition,
  NotificationPosition,
  ValueTarget,
} from '../dbos/read'

export class InvalidCommunicationParamError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidCommunicationParamError'
  }
}

export const maxKeyLength = 4_096
const maxInteger = 2_147_483_647

export type CommunicationQuery =
  | { kind: 'first' }
  | { kind: 'more'; request: CommunicationRequest }
  | { kind: 'stream-values'; key: string; after: number }

function textParam(params: URLSearchParams, name: string): string {
  const value = params.get(name)
  if (value === null) {
    throw new InvalidCommunicationParamError(`${name} is required`)
  }
  if (value.length > maxKeyLength) {
    throw new InvalidCommunicationParamError(`${name} must be at most ${maxKeyLength} characters`)
  }
  if (value.includes('\u0000')) {
    throw new InvalidCommunicationParamError(`${name} must not contain a NUL character`)
  }
  return value
}

function wholeNumber(name: string, value: string, max: number): number {
  const number = Number(value)
  if (!/^(0|[1-9][0-9]*)$/.test(value) || number > max) {
    throw new InvalidCommunicationParamError(`${name} must be a whole number from 0 to ${max}`)
  }
  return number
}

function historyPosition(value: string): HistoryPosition {
  const match = /^(0|[1-9][0-9]*):(.*)$/s.exec(value)
  if (
    match === null ||
    Number(match[1]) > maxInteger ||
    (match[2] as string).length > maxKeyLength ||
    (match[2] as string).includes('\u0000')
  ) {
    throw new InvalidCommunicationParamError(
      'after must be a step number, a colon and an event key for the history',
    )
  }
  return { step: Number(match[1]), key: match[2] as string }
}

function notificationPosition(value: string): NotificationPosition {
  const match = /^(0|[1-9][0-9]*):(.+)$/s.exec(value)
  if (
    match === null ||
    !Number.isSafeInteger(Number(match[1])) ||
    (match[2] as string).length > maxKeyLength ||
    (match[2] as string).includes('\u0000')
  ) {
    throw new InvalidCommunicationParamError(
      'after must be a time in milliseconds, a colon and a message id for notifications',
    )
  }
  return { createdAt: Number(match[1]), id: match[2] as string }
}

export function formatHistoryPosition(position: HistoryPosition): string {
  return `${position.step}:${position.key}`
}

export function formatNotificationPosition(position: NotificationPosition): string {
  return `${position.createdAt}:${position.id}`
}

export function parseCommunicationQuery(params: URLSearchParams): CommunicationQuery {
  const section = params.get('section')
  if (section === null) {
    return { kind: 'first' }
  }
  const after = params.get('after')
  switch (section) {
    case 'events':
      return {
        kind: 'more',
        request: { section, after: after === null ? null : textParam(params, 'after') },
      }
    case 'streams':
      return {
        kind: 'more',
        request: { section, after: after === null ? null : textParam(params, 'after') },
      }
    case 'history':
      return {
        kind: 'more',
        request: { section, after: after === null ? null : historyPosition(after) },
      }
    case 'notifications':
      return {
        kind: 'more',
        request: { section, after: after === null ? null : notificationPosition(after) },
      }
    case 'stream-values':
      return {
        kind: 'stream-values',
        key: textParam(params, 'key'),
        after: after === null ? -1 : wholeNumber('after', after, maxInteger),
      }
    default:
      throw new InvalidCommunicationParamError(
        'section must be events, history, streams, notifications or stream-values',
      )
  }
}

export function parseValueTarget(params: URLSearchParams): ValueTarget {
  const kind = params.get('kind')
  switch (kind) {
    case 'event':
      return { kind, key: textParam(params, 'key') }
    case 'history':
      return {
        kind,
        step: wholeNumber('step', params.get('step') ?? '', maxInteger),
        key: textParam(params, 'key'),
      }
    case 'stream':
      return {
        kind,
        key: textParam(params, 'key'),
        offset: wholeNumber('offset', params.get('offset') ?? '', maxInteger),
      }
    case 'notification':
      return { kind, id: textParam(params, 'message') }
    default:
      throw new InvalidCommunicationParamError(
        'kind must be event, history, stream or notification',
      )
  }
}

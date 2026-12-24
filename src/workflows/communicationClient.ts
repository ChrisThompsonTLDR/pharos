import type {
  CommunicationMore,
  CommunicationPage,
  HistoryPosition,
  NotificationPosition,
  StreamValueEntry,
  ValueTarget,
} from '../server/dbos/read'
import type {
  CommunicationResponse,
  CommunicationValueResponse,
} from '../server/workflows/communication'
import {
  formatHistoryPosition,
  formatNotificationPosition,
} from '../server/workflows/communicationParams'
import { backgroundPollHeader, getJson } from './client'

export type CommunicationFirst = Extract<CommunicationResponse, { kind: 'first' }>
export type { CommunicationValueResponse }

const accept = { accept: 'application/json' }

function address(params: Record<string, string>): string {
  return `/api/workflow-communication?${new URLSearchParams(params)}`
}

function expect<K extends CommunicationResponse['kind']>(
  reply: CommunicationResponse,
  kind: K,
): Extract<CommunicationResponse, { kind: K }> {
  if (reply.kind !== kind) {
    throw new Error(`the server answered a ${reply.kind} reply to a ${kind} request`)
  }
  return reply as Extract<CommunicationResponse, { kind: K }>
}

export async function fetchCommunication(
  workflowId: string,
  background: boolean,
  signal: AbortSignal,
): Promise<CommunicationFirst> {
  const headers: Record<string, string> = { ...accept }
  if (background) {
    headers[backgroundPollHeader] = '1'
  }
  const reply = await getJson<CommunicationResponse>(address({ id: workflowId }), headers, signal)
  return expect(reply, 'first')
}

async function more<S extends CommunicationMore['section']>(
  workflowId: string,
  section: S,
  after: string,
): Promise<Extract<CommunicationMore, { section: S }>> {
  const reply = await getJson<CommunicationResponse>(
    address({ id: workflowId, section, after }),
    accept,
    new AbortController().signal,
  )
  if (reply.kind !== 'more' || reply.section !== section) {
    throw new Error(`the server answered a ${reply.kind} reply to a ${section} request`)
  }
  return reply as unknown as Extract<CommunicationMore, { section: S }>
}

export async function fetchMoreEvents(workflowId: string, after: string) {
  return (await more(workflowId, 'events', after)).page
}

export async function fetchMoreHistory(workflowId: string, after: HistoryPosition) {
  return (await more(workflowId, 'history', formatHistoryPosition(after))).page
}

export async function fetchMoreStreams(workflowId: string, after: string) {
  return (await more(workflowId, 'streams', after)).page
}

export async function fetchMoreNotifications(workflowId: string, after: NotificationPosition) {
  return (await more(workflowId, 'notifications', formatNotificationPosition(after))).page
}

export async function fetchStreamValues(
  workflowId: string,
  key: string,
  after: number | null,
): Promise<CommunicationPage<StreamValueEntry, number>> {
  const params: Record<string, string> = { id: workflowId, section: 'stream-values', key }
  if (after !== null) {
    params.after = String(after)
  }
  const reply = await getJson<CommunicationResponse>(
    address(params),
    accept,
    new AbortController().signal,
  )
  return expect(reply, 'stream-values').page
}

export function fetchCommunicationValue(
  workflowId: string,
  target: ValueTarget,
  signal: AbortSignal,
): Promise<CommunicationValueResponse> {
  const params: Record<string, string> = { id: workflowId, kind: target.kind }
  switch (target.kind) {
    case 'event':
      params.key = target.key
      break
    case 'history':
      params.key = target.key
      params.step = String(target.step)
      break
    case 'stream':
      params.key = target.key
      params.offset = String(target.offset)
      break
    case 'notification':
      params.message = target.id
      break
  }
  return getJson(`/api/workflow-communication-value?${new URLSearchParams(params)}`, accept, signal)
}

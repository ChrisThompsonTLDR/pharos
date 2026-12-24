import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchCommunication,
  fetchCommunicationValue,
  fetchMoreHistory,
  fetchMoreNotifications,
  fetchStreamValues,
} from './communicationClient'

type Seen = { url: string; headers: Record<string, string> }

function stubFetch(status: number, body: unknown): Seen[] {
  const seen: Seen[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers })
      return Response.json(body, { status })
    }),
  )
  return seen
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the events and streams requests', () => {
  it('send the workflow id as a query value, and mark a background refresh', async () => {
    const seen = stubFetch(200, { kind: 'first' })
    await fetchCommunication('a/b c', true, new AbortController().signal)
    expect(seen[0]?.url).toBe('/api/workflow-communication?id=a%2Fb+c')
    expect(seen[0]?.headers['x-background-poll']).toBe('1')
  })

  it('read the history after a step and key, and notifications after a time and id', async () => {
    const seen = stubFetch(200, {
      kind: 'more',
      section: 'history',
      page: { items: [], next: null },
    })
    await fetchMoreHistory('wf', { step: 4, key: 'stage:1' })
    expect(new URL(seen[0]?.url ?? '', 'http://x').searchParams.get('after')).toBe('4:stage:1')
    const more = stubFetch(200, {
      kind: 'more',
      section: 'notifications',
      page: { items: [], next: null },
    })
    await fetchMoreNotifications('wf', { createdAt: 99, id: 'm-1' })
    expect(more[0]?.url).toBe(
      '/api/workflow-communication?id=wf&section=notifications&after=99%3Am-1',
    )
  })

  it('refuse a reply for another section than the one asked for', async () => {
    stubFetch(200, { kind: 'more', section: 'events', page: { items: [], next: null } })
    await expect(fetchMoreHistory('wf', { step: 1, key: 'a' })).rejects.toThrow(
      /events reply|history request/,
    )
  })

  it('read stream values from the start, or after an offset', async () => {
    const seen = stubFetch(200, {
      kind: 'stream-values',
      key: 'k',
      page: { items: [], next: null },
    })
    await fetchStreamValues('wf', 'audit', null)
    await fetchStreamValues('wf', 'audit', 199)
    expect(seen[0]?.url).toBe('/api/workflow-communication?id=wf&section=stream-values&key=audit')
    expect(seen[1]?.url).toBe(
      '/api/workflow-communication?id=wf&section=stream-values&key=audit&after=199',
    )
  })

  it('load a value by its place from a separate address', async () => {
    const seen = stubFetch(200, { value: {} })
    const signal = new AbortController().signal
    await fetchCommunicationValue('wf', { kind: 'history', step: 3, key: 'stage' }, signal)
    await fetchCommunicationValue('wf', { kind: 'notification', id: 'm-1' }, signal)
    expect(seen[0]?.url).toBe(
      '/api/workflow-communication-value?id=wf&kind=history&key=stage&step=3',
    )
    expect(seen[1]?.url).toBe(
      '/api/workflow-communication-value?id=wf&kind=notification&message=m-1',
    )
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchPayloadBody,
  fetchWorkflowDetail,
  fetchWorkflowFacets,
  fetchWorkflowList,
  fetchWorkflowPayloads,
  WorkflowListError,
} from './client'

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

describe('the workflow detail request', () => {
  it('marks a background refresh so it does not keep the session alive', async () => {
    const seen = stubFetch(200, { workflow: {} })
    await fetchWorkflowDetail('wf-1', true, new AbortController().signal)
    expect(seen[0]?.headers['x-background-poll']).toBe('1')
  })

  it('does not mark a first load or a retry', async () => {
    const seen = stubFetch(200, { workflow: {} })
    await fetchWorkflowDetail('wf-1', false, new AbortController().signal)
    expect(seen[0]?.headers['x-background-poll']).toBeUndefined()
  })

  it.each([
    ['..', 'id=..'],
    ['.', 'id=.'],
    ['a\\b', 'id=a%5Cb'],
    ['100%41', 'id=100%2541'],
    ['a/b c', 'id=a%2Fb+c'],
  ])('sends the id %j as a query value, never as a path segment', async (id, query) => {
    const seen = stubFetch(200, { workflow: {} })
    await fetchWorkflowDetail(id, false, new AbortController().signal)
    expect(seen[0]?.url).toBe(`/api/workflow-detail?${query}`)
  })

  it('turns a refusal into an error that carries its message', async () => {
    stubFetch(400, { error: 'bad_request', message: 'id must not contain control characters' })
    const failure = await fetchWorkflowDetail('x', false, new AbortController().signal).catch(
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(WorkflowListError)
    expect((failure as WorkflowListError).kind).toBe('bad_request')
    expect((failure as WorkflowListError).message).toBe('id must not contain control characters')
  })
})

describe('the workflow list request', () => {
  const base = {
    range: { range: '24h', from: undefined, to: undefined },
    after: null,
    asOf: null,
    total: true,
    list: { search: null, sort: null },
    background: false,
    signal: new AbortController().signal,
  }

  it('sends the search, its mode, the sort column and a direction that is not the default', async () => {
    const seen = stubFetch(200, { workflows: [] })
    await fetchWorkflowList({
      ...base,
      filters: {},
      list: {
        search: { text: 'a b&c', mode: 'contains' },
        sort: { field: 'name', direction: 'desc' },
      },
    })
    const query = new URL(seen[0]?.url ?? '', 'http://x').searchParams
    expect(query.get('search')).toBe('a b&c')
    expect(query.get('match')).toBe('contains')
    expect(query.get('sort')).toBe('name')
    expect(query.get('dir')).toBe('desc')
  })

  it('sends neither when none is chosen', async () => {
    const seen = stubFetch(200, { workflows: [] })
    await fetchWorkflowList({ ...base, filters: {} })
    const query = new URL(seen[0]?.url ?? '', 'http://x').searchParams
    expect(
      [...query.keys()].filter((key) => ['search', 'match', 'sort', 'dir'].includes(key)),
    ).toEqual([])
  })

  it('sends each filter value as a plain value, the empty string as an empty value and null as unset', async () => {
    const seen = stubFetch(200, { workflows: [] })
    await fetchWorkflowList({
      ...base,
      filters: {
        status: ['ERROR', 'PENDING'],
        applicationVersion: ['1.0'],
        user: ['a&b', '', null],
      },
    })
    const query = new URL(seen[0]?.url ?? '', 'http://x').searchParams
    expect(query.getAll('status')).toEqual(['ERROR', 'PENDING'])
    expect(query.getAll('version')).toEqual(['1.0'])
    expect(query.getAll('user')).toEqual(['a&b', ''])
    expect(query.getAll('unset')).toEqual(['user'])
    expect(query.has('facets')).toBe(false)
  })
})

describe('the workflow facets request', () => {
  it('asks its own endpoint, with the filters, the range and the facets that are open', async () => {
    const seen = stubFetch(200, { facets: {} })
    await fetchWorkflowFacets({
      range: { range: '7d', from: undefined, to: undefined },
      filters: { name: ['x'] },
      search: { text: 'pay', mode: 'prefix' },
      expand: ['name', 'user'],
      background: true,
      signal: new AbortController().signal,
    })
    const url = new URL(seen[0]?.url ?? '', 'http://x')
    expect(url.pathname).toBe('/api/workflow-facets')
    expect(url.searchParams.get('range')).toBe('7d')
    expect(url.searchParams.get('search')).toBe('pay')
    expect(url.searchParams.has('match')).toBe(false)
    expect(url.searchParams.getAll('name')).toEqual(['x'])
    expect(url.searchParams.getAll('expand')).toEqual(['name', 'user'])
    expect(seen[0]?.headers['x-background-poll']).toBe('1')
  })
})

describe('the payload requests', () => {
  it.each([
    ['..', 'id=..'],
    ['a/b c', 'id=a%2Fb+c'],
    ['100%41', 'id=100%2541'],
  ])('send the id %j as a query value', async (id, query) => {
    const seen = stubFetch(200, { payloads: {} })
    await fetchWorkflowPayloads(id, false, new AbortController().signal)
    expect(seen[0]?.url).toBe(`/api/workflow-payloads?${query}`)
    await fetchPayloadBody(id, 'output', new AbortController().signal)
    expect(seen[1]?.url).toBe(`/api/workflow-payload-load?${query}&part=output`)
  })

  it('load a payload body from a separate address than the payload list', async () => {
    const seen = stubFetch(200, { body: {} })
    await fetchPayloadBody('wf-1', 'input', new AbortController().signal)
    expect(seen[0]?.url).toBe('/api/workflow-payload-load?id=wf-1&part=input')
    expect(seen[0]?.url).not.toContain('/api/workflow-payloads')
  })

  it('turn a refusal into an error that carries its message', async () => {
    stubFetch(404, { error: 'not_found', message: 'This workflow no longer exists.' })
    const failure = await fetchPayloadBody('x', 'input', new AbortController().signal).catch(
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(WorkflowListError)
    expect((failure as WorkflowListError).kind).toBe('not_found')
  })
})

describe('the payload list refresh', () => {
  it('is marked as a background read only when asked', async () => {
    const seen = stubFetch(200, { payloads: {} })
    await fetchWorkflowPayloads('wf-1', true, new AbortController().signal)
    await fetchWorkflowPayloads('wf-1', false, new AbortController().signal)
    expect(seen[0]?.headers['x-background-poll']).toBe('1')
    expect(seen[1]?.headers['x-background-poll']).toBeUndefined()
  })
})

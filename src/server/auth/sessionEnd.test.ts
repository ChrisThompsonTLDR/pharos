import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startInstance } from '../../start'
import { getApp, setApp } from '../runtime'
import type { App } from '../startup'
import { csrfHeader, sessionCookie } from './gate'
import { createSignInGuard } from './signInGuard'

type Handler = (context: {
  request: Request
  params: Record<string, string>
}) => Response | Promise<Response>

type RouteModule = {
  Route: { options: { server: { handlers: Record<string, Handler> } } }
}

type Next = () => Promise<{ response: Response }>

const modules = import.meta.glob<RouteModule>('../../routes/api/**/*.ts', { eager: true })

const handlers = new Map(
  Object.entries(modules).flatMap(([file, { Route }]) => {
    const path = file
      .replace('../../routes', '')
      .replace(/\.ts$/, '')
      .replace(/\/index$/, '')
    const url = path.replace(/[^/]+$/, (last) => last.replaceAll('.', '/'))
    return Object.entries(Route.options.server.handlers).map(
      ([method, handler]) => [`${method} ${url}`, handler] as const,
    )
  }),
)

const id = 'id=workflow-1'
const scope = 'a-confirmed-scope'

type Call = { query?: string; body?: unknown; params?: Record<string, string>; reads?: number }

const readsTheSessionAgain: Record<string, Call> = {
  'GET /api/active-connection/gate': {},
  'PUT /api/active-connection': { body: { id: '1' } },
  'GET /api/connections': {},
  'POST /api/connections': {
    body: { name: 'orders', writeUrl: 'postgres://u:p@127.0.0.1:1/orders' },
  },
  'DELETE /api/connections/$id': { params: { id: '1' } },
  'POST /api/users': { body: { username: 'a', password: 'b', role: 'viewer' } },
  'PATCH /api/users/$id': { params: { id: '1' }, body: { role: 'viewer' } },
  'DELETE /api/users/$id': { params: { id: '1' } },
  'POST /api/auth/password': { body: { currentPassword: 'a', newPassword: 'b' } },
  'GET /api/executors': {},
  'POST /api/index-coverage/recheck': {},
  'GET /api/overview/$panel': { params: { panel: 'counts' } },
  'GET /api/queues': {},
  'GET /api/schedules': {},
  'GET /api/workflows': {},
  'GET /api/workflow-facets': {},
  'GET /api/workflow-detail': { query: id },
  'GET /api/workflow-steps': { query: id },
  'GET /api/workflow-payloads': { query: id },
  'GET /api/workflow-payload-load': { query: `${id}&part=input` },
  'GET /api/workflow-related': { query: `${id}&section=lineage` },
  'GET /api/workflow-communication': { query: id },
  'GET /api/workflow-communication-value': { query: `${id}&kind=event&key=progress` },
  'GET /api/workflow-actions/cancel-scope': { query: id },
  'POST /api/workflow-actions/cancel': {
    body: { id: 'workflow-1', cancelChildren: false, expectedCount: 1, scope },
  },
  'GET /api/workflow-actions/delete-scope': { query: id },
  'POST /api/workflow-actions/delete': {
    body: { id: 'workflow-1', deleteChildren: false, expectedCount: 1, scope },
  },
  'GET /api/workflow-actions/enqueue': { reads: 2 },
  'POST /api/workflow-actions/enqueue': { body: { name: 'report', queueName: 'reports' } },
  'GET /api/workflow-actions/fork': { query: id, reads: 2 },
  'POST /api/workflow-actions/fork': { body: { id: 'workflow-1', startStep: 0, scope } },
  'GET /api/workflow-actions/resume': { query: id, reads: 2 },
  'POST /api/workflow-actions/resume': { body: { id: 'workflow-1', scope } },
  'GET /api/workflow-actions/rewind': { query: id, reads: 2 },
  'POST /api/workflow-actions/rewind': { body: { id: 'workflow-1', startStep: 0, scope } },
  'POST /api/workflow-actions/send': { body: { id: 'workflow-1', message: '1' } },
  'POST /api/bulk-actions/$action/scope': {
    params: { action: 'cancel' },
    body: { ids: ['workflow-1'] },
  },
  'POST /api/bulk-actions/$action/start': {
    params: { action: 'cancel' },
    body: { ids: ['workflow-1'], expectedCount: 1, scope },
  },
  'GET /api/bulk-actions/run': { query: 'id=1' },
  'POST /api/bulk-actions/run/stop': { body: { id: '1' } },
  'GET /api/queue-actions/delete-scope': { query: 'name=reports' },
  'POST /api/queue-actions/delete': { body: { name: 'reports', scope } },
  'POST /api/queue-actions/register': { body: { name: 'reports' } },
  'GET /api/schedule-actions/context': { query: 'name=nightly', reads: 2 },
  ...Object.fromEntries(
    ['backfill', 'create', 'delete', 'pause', 'resume', 'trigger', 'update'].map((action) => [
      `POST /api/schedule-actions/${action}`,
      { body: { name: 'nightly', scope } },
    ]),
  ),
}

const readsTheSessionOnlyInTheGate = [
  'GET /api/audit',
  'GET /api/audit/chain',
  'GET /api/connections/$id',
  'GET /api/users',
  'POST /api/auth/logout',
  'POST /api/connections/$id/check',
]

const checksTheConnectionBeforeItReadsTheSessionAgain = ['PUT /api/connections/$id']

const isPublic = [
  'GET /api/auth/csrf',
  'GET /api/auth/oidc/callback',
  'GET /api/auth/oidc/login',
  'GET /api/auth/session',
  'POST /api/auth/login',
]

let liveReads = 0
let sessionReads = 0

const session = { user_id: '1', username: 'ada', role: 'admin', csrf_token: 'csrf-token' }

const query = async (sql: string) => {
  if (!sql.includes('FROM sessions s JOIN users u')) {
    return { rows: [] }
  }
  sessionReads += 1
  return { rows: sessionReads <= liveReads ? [session] : [] }
}

const app = {
  config: {
    authMode: 'local',
    allowedHosts: [],
    sessionIdleTimeoutHours: 8,
    sessionMaxHours: 168,
    encryptionKey: Buffer.alloc(32, 1),
    statementTimeoutSeconds: 1,
    actionTimeoutSeconds: 1,
    poolSize: 1,
    sortCap: 100,
    bulkCap: 100,
    scanRows: 100,
  },
  store: { pool: { query } },
  absentUserHash: '',
  signInGuard: createSignInGuard(),
  oidc: undefined,
} as unknown as App

async function throughTheGate(name: string, call: Call, handler: Handler): Promise<Response> {
  const [method = '', path = ''] = name.split(' ')
  const params = call.params ?? {}
  const concrete = path.replace(/\$(\w+)/g, (_, key: string) => params[key] ?? 'missing')
  const request = new Request(`http://localhost:3000${concrete}?${call.query ?? ''}`, {
    method,
    headers: {
      cookie: `${sessionCookie}=token`,
      [csrfHeader]: session.csrf_token,
      ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
  })
  const { requestMiddleware } = await startInstance.getOptions()
  const gateMiddleware = requestMiddleware?.[0] as unknown as {
    options: {
      server: (context: {
        request: Request
        next: Next
      }) => Promise<Response | { response: Response }>
    }
  }
  const answer = await gateMiddleware.options.server({
    request,
    next: async () => ({ response: await handler({ request, params }) }),
  })
  return answer instanceof Response ? answer : answer.response
}

function handlerOf(name: string): Handler {
  const handler = handlers.get(name as `${string} ${string}`)
  if (handler === undefined) {
    throw new Error(`no route serves ${name}`)
  }
  return handler
}

describe('a session that ends after the gate let the request through', () => {
  beforeAll(() => {
    expect(() => getApp()).toThrow()
    setApp(app)
  })
  afterAll(() => {
    setApp(undefined as unknown as App)
  })

  it('has a case for every API route, so a new route cannot be left out', () => {
    expect([...handlers.keys()].sort()).toEqual(
      [
        ...Object.keys(readsTheSessionAgain),
        ...readsTheSessionOnlyInTheGate,
        ...checksTheConnectionBeforeItReadsTheSessionAgain,
        ...isPublic,
      ].sort(),
    )
  })

  const cases = Object.entries(readsTheSessionAgain).flatMap(([name, call]) =>
    Array.from({ length: call.reads ?? 1 }, (_, index) => ({ name, call, live: index + 1 })),
  )

  it.each(cases)(
    '$name answers 401 when read $live was the last live one',
    async ({ name, call, live }) => {
      liveReads = live
      sessionReads = 0
      const response = await throughTheGate(name, call, handlerOf(name))
      expect({
        status: response.status,
        body: await response.json(),
        cache: response.headers.get('cache-control'),
        guarded: response.headers.has('x-content-type-options'),
        sessionReads,
      }).toEqual({
        status: 401,
        body: { error: 'unauthenticated', message: 'Sign in first' },
        cache: 'no-store',
        guarded: true,
        sessionReads: live + 1,
      })
    },
  )

  it('still fails loudly for any other error', async () => {
    liveReads = 1
    sessionReads = 0
    const broken = new Error('the store is gone')
    await expect(
      throughTheGate('GET /api/workflows', {}, () => Promise.reject(broken)),
    ).rejects.toBe(broken)
  })
})

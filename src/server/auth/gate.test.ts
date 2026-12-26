import type pg from 'pg'
import { describe, expect, it } from 'vitest'
import type { AuthMode } from '../config'
import { maxBodyBytes, maxPublicBodyBytes } from '../requestBody'
import { type AuthDeps, gate } from './gate'
import { createSignInGuard } from './signInGuard'

function depsFor(authMode: AuthMode, allowedHosts: string[] = []): AuthDeps {
  return {
    pool: undefined as unknown as pg.Pool,
    authMode,
    sessionIdleTimeoutHours: 8,
    sessionMaxHours: 168,
    absentUserHash: '',
    signInGuard: createSignInGuard(),
    oidc: undefined,
    allowedHosts,
  }
}

function request(method: string, path: string, headers: Record<string, string>): Request {
  return new Request(`http://localhost:3000${path}`, { method, headers })
}

function post(path: string, headers: Record<string, string>): Request {
  return request('POST', path, {
    host: 'localhost:3000',
    'content-type': 'application/json',
    ...headers,
  })
}

async function refusal(deps: AuthDeps, req: Request) {
  const response = await gate(deps, req)
  return response === null
    ? null
    : { status: response.status, body: (await response.json()) as { error: string } }
}

describe('the declared size of a request body', () => {
  it('lets a sign-in body up to the public limit through', async () => {
    const req = post('/api/auth/login', { 'content-length': String(maxPublicBodyBytes) })
    expect(await refusal(depsFor('local'), req)).toBeNull()
  })

  it('refuses a sign-in body declared over the public limit before anything reads it', async () => {
    const req = post('/api/auth/login', { 'content-length': String(maxPublicBodyBytes + 1) })
    expect(await refusal(depsFor('local'), req)).toEqual({
      status: 413,
      body: expect.objectContaining({ error: 'body_too_large' }),
    })
  })

  it('leaves a body without a declared size to the reader, which counts what arrives', async () => {
    const req = post('/api/auth/login', { 'transfer-encoding': 'chunked' })
    expect(await refusal(depsFor('local'), req)).toBeNull()
  })

  it('refuses a Content-Length that is not a number as a bad request', async () => {
    const req = post('/api/auth/login', { 'content-length': '12abc' })
    expect(await refusal(depsFor('local'), req)).toEqual({
      status: 400,
      body: expect.objectContaining({ error: 'bad_request' }),
    })
  })

  it('lets a signed-in request declare up to the larger limit, and no more', async () => {
    const at = post('/api/workflow-actions/cancel', { 'content-length': String(maxBodyBytes) })
    expect(await refusal(depsFor('insecure-no-auth'), at)).toBeNull()
    const over = post('/api/workflow-actions/cancel', {
      'content-length': String(maxBodyBytes + 1),
    })
    expect((await refusal(depsFor('insecure-no-auth'), over))?.status).toBe(413)
  })
})

describe('the Host a request names', () => {
  it.each([
    'localhost:3000',
    'localhost',
    '127.0.0.1:3000',
    '[::1]:3000',
    'ui-noauth.localhost:3000',
  ])('lets %s reach a no-auth instance', async (host) => {
    expect(await refusal(depsFor('insecure-no-auth'), request('GET', '/', { host }))).toBeNull()
  })

  it.each(['evil.example:3000', 'evil.example', '192.168.1.20:3000', 'localhost.evil.example'])(
    'refuses %s in no-auth mode, reads included, as a DNS-rebinding page would send it',
    async (host) => {
      const deps = depsFor('insecure-no-auth')
      expect(await refusal(deps, request('GET', '/api/workflows', { host }))).toEqual({
        status: 403,
        body: expect.objectContaining({ error: 'host_not_allowed' }),
      })
      const write = request('POST', '/api/workflow-actions/cancel', {
        host,
        origin: `http://${host}`,
      })
      expect((await refusal(deps, write))?.status).toBe(403)
    },
  )

  it('lets a listed name through in no-auth mode, on its port or any port', async () => {
    const deps = depsFor('insecure-no-auth', ['trial.internal:8080', '10.0.0.5'])
    expect(await refusal(deps, request('GET', '/', { host: 'trial.internal:8080' }))).toBeNull()
    expect(await refusal(deps, request('GET', '/', { host: '10.0.0.5:3000' }))).toBeNull()
    expect(
      (await refusal(deps, request('GET', '/', { host: 'trial.internal:9090' })))?.status,
    ).toBe(403)
  })

  it('answers any name in the session modes unless a list is set, and then only the list and loopback', async () => {
    const open = depsFor('local')
    expect(await refusal(open, request('GET', '/health', { host: 'ui.example.com' }))).toBeNull()
    const listed = depsFor('local', ['ui.example.com'])
    expect(await refusal(listed, request('GET', '/health', { host: 'ui.example.com' }))).toBeNull()
    expect(await refusal(listed, request('GET', '/health', { host: '127.0.0.1:3000' }))).toBeNull()
    expect(
      (await refusal(listed, request('GET', '/health', { host: 'other.example' })))?.status,
    ).toBe(403)
  })
})

describe('a request without a session', () => {
  async function answer(method: string, path: string, headers: Record<string, string>) {
    const response = await gate(
      depsFor('local'),
      request(method, path, { host: 'localhost:3000', ...headers }),
    )
    return { status: response?.status, location: response?.headers.get('location') }
  }

  it.each<Record<string, string>>([{ accept: 'text/html,*/*;q=0.8' }, { accept: '*/*' }, {}])(
    'is sent from a page to sign in with %j, so a shared link shows its preview',
    async (headers) => {
      expect(await answer('GET', '/', headers)).toEqual({
        status: 302,
        location: '/login?next=%2F',
      })
      expect(await answer('GET', '/workflows?status=ERROR', headers)).toEqual({
        status: 302,
        location: '/login?next=%2Fworkflows%3Fstatus%3DERROR',
      })
    },
  )

  it.each(['/api/workflows', '/API/workflows', '//api/workflows', '/api'])(
    'gets 401 from %s with */*, as a script expects',
    async (path) => {
      expect((await answer('GET', path, { accept: '*/*' })).status).toBe(401)
    },
  )

  it('gets 401 from a page address when it asks only for JSON or sends a write', async () => {
    expect((await answer('GET', '/workflows', { accept: 'application/json' })).status).toBe(401)
    const write = { accept: '*/*', 'content-type': 'application/json' }
    expect((await answer('POST', '/workflows', write)).status).toBe(401)
  })
})

import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type FlowState, flowKeyFrom, openFlow, sealFlow } from '../../src/server/auth/oidc'
import { hashPassword } from '../../src/server/auth/password'
import {
  beginSignIn,
  callback,
  clientId,
  clientSecret,
  issuer,
  type ProviderProxy,
  redirectUrl,
  signInAtProvider,
  startProviderProxy,
  subjectOf,
} from './oidc/provider'
import { createDatabase, query, type TestDatabase } from './postgres'
import { runUntilExit, startServer, testEncryptionKey } from './server'

const sessionCookie = '__Host-dbos-ui-session'
const flowCookie = '__Host-dbos-ui-oidc-flow'
const flowKey = flowKeyFrom(Buffer.from(testEncryptionKey, 'base64'))

function resealed(cookie: string, change: Partial<FlowState>): string {
  const sealed = decodeURIComponent(cookie.slice(`${flowCookie}=`.length))
  const flow = openFlow(flowKey, sealed, Date.now())
  return `${flowCookie}=${encodeURIComponent(sealFlow(flowKey, { ...flow, ...change }))}`
}

const oidcSettings = {
  PHAROS_AUTH_MODE: 'oidc',
  PHAROS_OIDC_ISSUER: issuer,
  PHAROS_OIDC_CLIENT_ID: clientId,
  PHAROS_OIDC_CLIENT_SECRET: clientSecret,
  PHAROS_OIDC_REDIRECT_URL: redirectUrl,
  PHAROS_OIDC_ALLOW_INSECURE_HTTP: 'true',
}

let proxy: ProviderProxy
let database: TestDatabase
let server: Awaited<ReturnType<typeof startServer>>
let unreachableServer: Awaited<ReturnType<typeof startServer>>
let unreachableDatabase: TestDatabase
let erinSubject: string

beforeAll(async () => {
  proxy = await startProviderProxy()
  database = await createDatabase()
  erinSubject = await subjectOf('erin@example.test')
  server = await startServer({
    PHAROS_STORE_URL: database.url,
    ...oidcSettings,
    PHAROS_OIDC_ADMIN_SUBJECTS: `someone-else, ${erinSubject}`,
  })
  const local = new pg.Client({ connectionString: database.url })
  await local.connect()
  try {
    await local.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
      'carol@example.test',
      await hashPassword('local-carol-password-1'),
      'operator',
    ])
  } finally {
    await local.end()
  }
  unreachableDatabase = await createDatabase()
  unreachableServer = await startServer({
    PHAROS_STORE_URL: unreachableDatabase.url,
    ...oidcSettings,
    PHAROS_OIDC_ISSUER: 'http://127.0.0.1:1/dex',
  })
})

afterAll(async () => {
  await Promise.allSettled([proxy?.stop(), server?.stop(), unreachableServer?.stop()])
  await Promise.allSettled([database?.drop(), unreachableDatabase?.drop()])
})

beforeEach(async () => {
  proxy.setMode('pass')
  await query(database.url, 'DELETE FROM sessions')
  await query(database.url, 'DELETE FROM users WHERE oidc_subject IS NOT NULL')
})

type Signed = { cookie: string; csrfToken: string }

async function signIn(email: string, next?: string) {
  const start = await beginSignIn(server.baseUrl, next)
  const authorized = await signInAtProvider(start.authorizeUrl, email)
  const response = await callback(server.baseUrl, authorized, start.flowCookie)
  return { start, authorized, response }
}

async function signedIn(email: string): Promise<Signed> {
  const { response } = await signIn(email)
  expect(response.status).toBe(302)
  const cookie = sessionCookieOf(response)
  const view = await fetch(`${server.baseUrl}/api/auth/session`, { headers: { cookie } })
  const body = (await view.json()) as { csrfToken: string }
  return { cookie, csrfToken: body.csrfToken }
}

function sessionCookieOf(response: Response): string {
  const found = response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${sessionCookie}=`) && !cookie.includes('Max-Age=0'))
  if (found === undefined) {
    throw new Error(`no session cookie was set: ${response.headers.getSetCookie().join(' | ')}`)
  }
  return found.split(';')[0] ?? ''
}

async function expectRefused(response: Response, failure: string) {
  expect(response.status).toBe(302)
  expect(response.headers.get('location')).toBe(`/login?error=${failure}`)
  const cookies = response.headers.getSetCookie()
  expect(cookies.some((cookie) => cookie.startsWith(`${sessionCookie}=`))).toBe(false)
  expect(await query(database.url, 'SELECT 1 FROM sessions')).toHaveLength(0)
  expect(
    await query(database.url, 'SELECT 1 FROM users WHERE oidc_subject IS NOT NULL'),
  ).toHaveLength(0)
}

async function loginPage(failure: string) {
  const page = await fetch(`${server.baseUrl}/login?error=${failure}`, {
    headers: { accept: 'text/html' },
  })
  return (await page.text()).replaceAll('<!-- -->', '')
}

describe('signing in through a real OIDC provider', () => {
  it('sends the person to the provider with PKCE, state and nonce, and starts no session yet', async () => {
    const start = await beginSignIn(server.baseUrl)
    const url = new URL(start.authorizeUrl)
    expect(`${url.origin}${url.pathname}`).toBe(`${issuer}/auth`)
    expect(url.searchParams.get('client_id')).toBe(clientId)
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('redirect_uri')).toBe(redirectUrl)
    expect(url.searchParams.get('scope')).toBe('openid email profile')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{20,}$/)
    expect(url.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{20,}$/)
    expect(start.flowCookie).toMatch(new RegExp(`^${flowCookie}=v1\\.[A-Za-z0-9_-]{100,}$`))
    expect(await query(database.url, 'SELECT 1 FROM sessions')).toHaveLength(0)
  })

  it('makes a first-time person a viewer, signs them in and keeps the page they wanted', async () => {
    const { response } = await signIn('alice@example.test', '/workflows?status=error')
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/workflows?status=error')
    expect(
      response.headers.getSetCookie().some((cookie) => cookie.startsWith(`${flowCookie}=; `)),
    ).toBe(true)
    const cookie = sessionCookieOf(response)
    const view = await fetch(`${server.baseUrl}/api/auth/session`, { headers: { cookie } })
    expect(await view.json()).toEqual({
      authMode: 'oidc',
      user: { username: 'alice@example.test', role: 'viewer' },
      csrfToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    })
    const rows = await query<{ password_hash: string | null; oidc_issuer: string }>(
      database.url,
      "SELECT password_hash, oidc_issuer FROM users WHERE username = 'alice@example.test'",
    )
    expect(rows).toEqual([{ password_hash: null, oidc_issuer: issuer }])
  })

  it('does not follow a next address that leaves the site', async () => {
    const { response } = await signIn('alice@example.test', 'https://evil.example/')
    expect(response.headers.get('location')).toBe('/')
  })

  it('recognizes the same person next time, keeps a role an admin changed, and creates no second user', async () => {
    await signedIn('bob@example.test')
    await query(
      database.url,
      "UPDATE users SET role = 'operator' WHERE username = 'bob@example.test'",
    )
    const again = await signedIn('bob@example.test')
    const view = await fetch(`${server.baseUrl}/api/auth/session`, {
      headers: { cookie: again.cookie },
    })
    expect(((await view.json()) as { user: { role: string } }).user.role).toBe('operator')
    expect(
      await query(database.url, "SELECT 1 FROM users WHERE username = 'bob@example.test'"),
    ).toHaveLength(1)
  })

  it('never links a person to a local account that has the same name', async () => {
    const { response } = await signIn('carol@example.test')
    expect(response.status).toBe(302)
    const users = await query<{ username: string; role: string; has_password: boolean }>(
      database.url,
      `SELECT username, role, password_hash IS NOT NULL AS has_password
         FROM users WHERE username LIKE 'carol@example.test%' ORDER BY has_password DESC`,
    )
    expect(users).toHaveLength(2)
    expect(users[0]).toEqual({
      username: 'carol@example.test',
      role: 'operator',
      has_password: true,
    })
    expect(users[1]?.username).toMatch(/^carol@example\.test\+[0-9a-f]{8}$/)
    expect(users[1]).toMatchObject({ role: 'viewer', has_password: false })
  })

  it('makes a person whose subject is listed an admin on first sign-in, and never changes the role afterwards', async () => {
    const first = await signedIn('erin@example.test')
    const roleOf = async (cookie: string) => {
      const view = await fetch(`${server.baseUrl}/api/auth/session`, { headers: { cookie } })
      return ((await view.json()) as { user: { role: string } }).user.role
    }
    expect(await roleOf(first.cookie)).toBe('admin')
    await query(
      database.url,
      "UPDATE users SET role = 'viewer' WHERE username = 'erin@example.test'",
    )
    const again = await signedIn('erin@example.test')
    expect(await roleOf(again.cookie)).toBe('viewer')
    const other = await signedIn('alice@example.test')
    expect(await roleOf(other.cookie)).toBe('viewer')
  })

  it('turns local sign-in off and offers the provider on the sign-in page', async () => {
    const csrf = await fetch(`${server.baseUrl}/api/auth/csrf`)
    expect(csrf.status).toBe(404)
    const login = await fetch(`${server.baseUrl}/api/auth/login`, { method: 'POST' })
    expect(login.status).toBe(404)
    const page = await fetch(`${server.baseUrl}/login?next=%2Fqueues`, {
      headers: { accept: 'text/html' },
    })
    const html = await page.text()
    expect(html).toContain('Sign in with your identity provider')
    expect(html).toContain('/api/auth/oidc/login?next=%2Fqueues')
    expect(html).not.toContain('name="password"')
  })

  it('keeps the client secret out of the log', async () => {
    await signedIn('alice@example.test')
    expect(server.output()).not.toContain(clientSecret)
  })
})

describe('refusing a bad sign-in', () => {
  it('refuses a callback with a wrong state, and the sign-in page says why', async () => {
    const start = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(start.authorizeUrl, 'alice@example.test')
    authorized.searchParams.set('state', 'not-the-state-that-was-issued')
    await expectRefused(await callback(server.baseUrl, authorized, start.flowCookie), 'state')
    expect(await loginPage('state')).toContain('did not match this browser')
  })

  it('refuses a callback that has no state', async () => {
    const start = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(start.authorizeUrl, 'alice@example.test')
    authorized.searchParams.delete('state')
    await expectRefused(await callback(server.baseUrl, authorized, start.flowCookie), 'state')
  })

  it('refuses a callback from a browser that did not start the sign-in', async () => {
    const attacker = await beginSignIn(server.baseUrl)
    const victim = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(attacker.authorizeUrl, 'alice@example.test')
    await expectRefused(await callback(server.baseUrl, authorized, victim.flowCookie), 'state')
    await expectRefused(await callback(server.baseUrl, authorized, undefined), 'state')
  })

  it('refuses a second use of the same callback: the cookie is cleared and the provider refuses the used code', async () => {
    const start = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(start.authorizeUrl, 'alice@example.test')
    const first = await callback(server.baseUrl, authorized, start.flowCookie)
    expect(first.status).toBe(302)
    expect(
      first.headers
        .getSetCookie()
        .some((cookie) => cookie.startsWith(`${flowCookie}=;`) && cookie.includes('Max-Age=0')),
    ).toBe(true)
    await query(database.url, 'DELETE FROM sessions')
    await query(database.url, 'DELETE FROM users WHERE oidc_subject IS NOT NULL')
    await expectRefused(
      await callback(server.baseUrl, authorized, start.flowCookie),
      'provider_rejected',
    )
  })

  it('refuses a callback after the sign-in request expired', async () => {
    const start = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(start.authorizeUrl, 'alice@example.test')
    const expired = resealed(start.flowCookie, { issuedAtMs: Date.now() - 11 * 60 * 1000 })
    await expectRefused(await callback(server.baseUrl, authorized, expired), 'state')
  })

  it('refuses a sign-in cookie that this server did not seal', async () => {
    const start = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(start.authorizeUrl, 'alice@example.test')
    const otherKey = flowKeyFrom(Buffer.alloc(32, 99))
    const sealed = decodeURIComponent(start.flowCookie.slice(`${flowCookie}=`.length))
    const forged = sealFlow(otherKey, openFlow(flowKey, sealed, Date.now()))
    await expectRefused(
      await callback(server.baseUrl, authorized, `${flowCookie}=${encodeURIComponent(forged)}`),
      'state',
    )
  })

  it('refuses an ID token whose nonce is not the one this browser sent', async () => {
    const start = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(start.authorizeUrl, 'alice@example.test')
    const changed = resealed(start.flowCookie, { nonce: 'a-different-nonce' })
    await expectRefused(await callback(server.baseUrl, authorized, changed), 'nonce')
    expect(await loginPage('nonce')).toContain('answered a different sign-in request')
  })

  it('refuses an ID token that has expired', async () => {
    const start = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(start.authorizeUrl, 'alice@example.test')
    proxy.setMode('delay-token')
    await expectRefused(
      await callback(server.baseUrl, authorized, start.flowCookie),
      'token_expired',
    )
    expect(await loginPage('token_expired')).toContain('expired sign-in token')
  })

  it('refuses an ID token that is not signed by the provider keys', async () => {
    const start = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(start.authorizeUrl, 'alice@example.test')
    proxy.setMode('corrupt-signature')
    await expectRefused(
      await callback(server.baseUrl, authorized, start.flowCookie),
      'token_signature',
    )
    expect(await loginPage('token_signature')).toContain('not signed by its keys')
  })

  it('refuses when the provider rejects the PKCE code verifier', async () => {
    const start = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(start.authorizeUrl, 'alice@example.test')
    const changed = resealed(start.flowCookie, {
      codeVerifier: 'a-verifier-that-was-never-sent-0123456789abcdefghijklmnopq',
    })
    await expectRefused(await callback(server.baseUrl, authorized, changed), 'provider_rejected')
  })

  it('refuses when the provider reports that the person was denied', async () => {
    const start = await beginSignIn(server.baseUrl)
    const state = new URL(start.authorizeUrl).searchParams.get('state') ?? ''
    const denied = new URL(`${redirectUrl}?error=access_denied&state=${encodeURIComponent(state)}`)
    await expectRefused(await callback(server.baseUrl, denied, start.flowCookie), 'provider_denied')
  })

  it('refuses when the provider cannot be reached while the sign-in completes', async () => {
    const start = await beginSignIn(server.baseUrl)
    const authorized = await signInAtProvider(start.authorizeUrl, 'alice@example.test')
    proxy.setMode('down')
    await expectRefused(
      await callback(server.baseUrl, authorized, start.flowCookie),
      'provider_unreachable',
    )
  })

  it('refuses to start a sign-in when the provider cannot be reached, and says so on the page', async () => {
    const response = await fetch(`${unreachableServer.baseUrl}/api/auth/oidc/login`, {
      redirect: 'manual',
    })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/login?error=provider_unreachable')
    expect(
      response.headers.getSetCookie().some((cookie) => cookie.startsWith(`${sessionCookie}=`)),
    ).toBe(false)
    expect(
      response.headers.getSetCookie().some((cookie) => cookie.startsWith(`${flowCookie}=v1.`)),
    ).toBe(false)
    const page = await fetch(`${unreachableServer.baseUrl}/login?error=provider_unreachable`, {
      headers: { accept: 'text/html' },
    })
    expect((await page.text()).replaceAll('<!-- -->', '')).toContain('could not be reached')
    expect(unreachableServer.output()).toMatch(/oidc sign-in refused: provider_unreachable/)
  })

  it('keeps nothing in the store for a sign-in in progress, so a flood of starts cannot lock anyone out', async () => {
    const flood = await Promise.all(
      Array.from({ length: 300 }, () =>
        fetch(`${server.baseUrl}/api/auth/oidc/login`, { redirect: 'manual' }),
      ),
    )
    expect(flood.every((response) => response.status === 302)).toBe(true)
    expect(
      flood.every((response) =>
        (response.headers.get('location') ?? '').startsWith(`${issuer}/auth`),
      ),
    ).toBe(true)
    expect(await query(database.url, "SELECT to_regclass('oidc_flows') AS t")).toEqual([
      { t: null },
    ])
    expect(await query(database.url, 'SELECT 1 FROM sessions')).toHaveLength(0)
    const { response } = await signIn('alice@example.test')
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/')
  })

  it('shows no message for an error code it does not know', async () => {
    const html = await loginPage('made_up_code')
    expect(html).toContain('Sign in with your identity provider')
    expect(html).not.toContain('made_up_code')
    expect(html).not.toContain('role="alert"')
  })
})

async function api(who: Signed, method: string, path: string, body?: unknown) {
  return fetch(`${server.baseUrl}${path}`, {
    method,
    headers: {
      cookie: who.cookie,
      'x-csrf-token': who.csrfToken,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function userIdOf(username: string): Promise<string> {
  const rows = await query<{ id: string }>(
    database.url,
    `SELECT id::text FROM users WHERE username = '${username}'`,
  )
  const id = rows[0]?.id
  if (id === undefined) {
    throw new Error(`no user ${username}`)
  }
  return id
}

async function sessionUser(who: Signed): Promise<unknown> {
  const view = await fetch(`${server.baseUrl}/api/auth/session`, {
    headers: { cookie: who.cookie },
  })
  return ((await view.json()) as { user: unknown }).user
}

describe('managing OIDC users', () => {
  it('lists OIDC and local users with their source, and an OIDC admin changes a role', async () => {
    const erin = await signedIn('erin@example.test')
    await signedIn('alice@example.test')
    const listed = await api(erin, 'GET', '/api/users')
    const users = ((await listed.json()) as { users: Array<{ username: string; source: string }> })
      .users
    expect(users.find((u) => u.username === 'alice@example.test')?.source).toBe('oidc')
    expect(users.find((u) => u.username === 'carol@example.test')?.source).toBe('local')
    const id = await userIdOf('alice@example.test')
    expect((await api(erin, 'PATCH', `/api/users/${id}`, { role: 'operator' })).status).toBe(200)
    expect(
      await query(database.url, "SELECT role FROM users WHERE username = 'alice@example.test'"),
    ).toEqual([{ role: 'operator' }])
  })

  it('refuses a local user whose username an OIDC user holds', async () => {
    const erin = await signedIn('erin@example.test')
    await signedIn('alice@example.test')
    const response = await api(erin, 'POST', '/api/users', {
      username: 'Alice@Example.Test',
      password: 'valid-password-123',
      role: 'viewer',
    })
    expect(response.status).toBe(409)
  })

  it("ends a disabled OIDC user's sessions at once and refuses their next sign-in with the reason", async () => {
    const erin = await signedIn('erin@example.test')
    const alice = await signedIn('alice@example.test')
    const aliceAgain = await signedIn('alice@example.test')
    const id = await userIdOf('alice@example.test')
    expect((await api(erin, 'PATCH', `/api/users/${id}`, { disabled: true })).status).toBe(200)
    expect(await sessionUser(alice)).toBeNull()
    expect(await sessionUser(aliceAgain)).toBeNull()
    const { response } = await signIn('alice@example.test')
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/login?error=account_disabled')
    expect(
      response.headers
        .getSetCookie()
        .some((cookie) => cookie.startsWith(`${sessionCookie}=`) && !cookie.includes('Max-Age=0')),
    ).toBe(false)
    expect(await query(database.url, `SELECT 1 FROM sessions WHERE user_id = ${id}`)).toHaveLength(
      0,
    )
    expect(
      await query(database.url, "SELECT 1 FROM users WHERE username LIKE 'alice@example.test%'"),
    ).toHaveLength(1)
    expect(await loginPage('account_disabled')).toContain('This account is disabled. Ask an admin.')
    expect((await api(erin, 'PATCH', `/api/users/${id}`, { disabled: false })).status).toBe(200)
    expect(await sessionUser(await signedIn('alice@example.test'))).toMatchObject({
      username: 'alice@example.test',
    })
  })

  it("ends a deleted OIDC user's sessions at once, and a later sign-in creates a new user", async () => {
    const erin = await signedIn('erin@example.test')
    const alice = await signedIn('alice@example.test')
    const id = await userIdOf('alice@example.test')
    expect((await api(erin, 'DELETE', `/api/users/${id}`)).status).toBe(200)
    expect(await sessionUser(alice)).toBeNull()
    await signedIn('alice@example.test')
    expect(await userIdOf('alice@example.test')).not.toBe(id)
  })
})

describe('sessions from OIDC behave as local sessions do', () => {
  const adminActions = ['/api/workflows/abc/cancel', '/api/queue-actions/unplanned']

  it('needs the forgery token for a write, as a local session does', async () => {
    const who = await signedIn('alice@example.test')
    await query(
      database.url,
      "UPDATE users SET role = 'operator' WHERE username = 'alice@example.test'",
    )
    const forged = await fetch(`${server.baseUrl}/api/workflows/abc/cancel`, {
      method: 'POST',
      headers: { cookie: who.cookie },
    })
    expect(forged.status).toBe(403)
    expect(((await forged.json()) as { error: string }).error).toBe('csrf')
    const genuine = await fetch(`${server.baseUrl}/api/workflows/abc/cancel`, {
      method: 'POST',
      headers: { cookie: who.cookie, 'x-csrf-token': who.csrfToken },
    })
    expect(genuine.status).toBe(404)
  })

  it('enforces the role from the store: a viewer is refused and an admin is let through', async () => {
    const who = await signedIn('alice@example.test')
    const act = (path: string) =>
      fetch(`${server.baseUrl}${path}`, {
        method: 'POST',
        headers: { cookie: who.cookie, 'x-csrf-token': who.csrfToken },
      })
    for (const path of adminActions) {
      expect((await act(path)).status, path).toBe(403)
    }
    await query(
      database.url,
      "UPDATE users SET role = 'admin' WHERE username = 'alice@example.test'",
    )
    for (const path of adminActions) {
      expect((await act(path)).status, path).toBe(404)
    }
  })

  it('expires after the idle period and sends a page request back to sign in', async () => {
    const who = await signedIn('alice@example.test')
    await query(database.url, "UPDATE sessions SET last_seen_at = now() - interval '9 hours'")
    const api = await fetch(`${server.baseUrl}/api/workflows`, { headers: { cookie: who.cookie } })
    expect(api.status).toBe(401)
    const page = await fetch(`${server.baseUrl}/queues`, {
      headers: { cookie: who.cookie, accept: 'text/html' },
      redirect: 'manual',
    })
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toBe('/login?next=%2Fqueues')
  })

  it('is renewed by use and not by a background poll', async () => {
    const who = await signedIn('alice@example.test')
    const idle = async () =>
      (
        await query<{ idle: number }>(
          database.url,
          'SELECT extract(epoch FROM now() - last_seen_at)::float AS idle FROM sessions',
        )
      )[0]?.idle ?? Number.NaN
    await query(database.url, "UPDATE sessions SET last_seen_at = now() - interval '7 hours'")
    await fetch(`${server.baseUrl}/api/workflows`, {
      headers: { cookie: who.cookie, 'x-background-poll': '1' },
    })
    expect(await idle()).toBeGreaterThan(7 * 3600 - 60)
    await fetch(`${server.baseUrl}/api/workflows`, { headers: { cookie: who.cookie } })
    expect(await idle()).toBeLessThan(60)
  })

  it('sets a Secure, HttpOnly, SameSite session cookie and signs out by deleting the session', async () => {
    const { response } = await signIn('alice@example.test')
    const cookies = response.headers.getSetCookie()
    expect(cookies.find((cookie) => cookie.startsWith(`${sessionCookie}=`))).toMatch(
      new RegExp(`^${sessionCookie}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; Secure; SameSite=Lax$`),
    )
    const cookie = sessionCookieOf(response)
    const view = await fetch(`${server.baseUrl}/api/auth/session`, { headers: { cookie } })
    const { csrfToken } = (await view.json()) as { csrfToken: string }
    const out = await fetch(`${server.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken },
    })
    expect(out.status).toBe(200)
    expect(await query(database.url, 'SELECT 1 FROM sessions')).toHaveLength(0)
    const after = await fetch(`${server.baseUrl}/api/auth/session`, { headers: { cookie } })
    expect(((await after.json()) as { user: unknown }).user).toBeNull()
  })

  it('refuses every action without a session', async () => {
    const response = await fetch(`${server.baseUrl}/api/workflows/abc/cancel`, { method: 'POST' })
    expect(response.status).toBe(401)
  })
})

describe('configuration', () => {
  it('refuses to start in oidc mode without the provider settings, naming the first missing one', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: database.url,
      PHAROS_AUTH_MODE: 'oidc',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_OIDC_ISSUER is required when PHAROS_AUTH_MODE is oidc/)
  })
})

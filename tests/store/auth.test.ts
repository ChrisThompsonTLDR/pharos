import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hash as argon2Hash } from '@node-rs/argon2'
import pg from 'pg'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDatabase, query, type TestDatabase } from './postgres'
import { runUntilExit, startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const operatorPassword = 'operator-password-123'
const cookieName = '__Host-dbos-ui-session'

let database: TestDatabase
const stoppers: Array<() => Promise<void>> = []

beforeEach(async () => {
  database = await createDatabase()
})

afterEach(async () => {
  await Promise.all(stoppers.splice(0).map((stop) => stop()))
  await database.drop()
})

function localSettings(extra: Record<string, string> = {}) {
  return {
    PHAROS_STORE_URL: database.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'Admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
    ...extra,
  }
}

async function start(settings: Record<string, string>) {
  const server = await startServer(settings)
  stoppers.push(server.stop)
  return server
}

async function seedUser(url: string, username: string, password: string, role: string) {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
      username,
      await hashPassword(password),
      role,
    ])
  } finally {
    await client.end()
  }
}

type Shared = { baseUrl: string; output: () => string; database: TestDatabase }
let sharedServer: Promise<Shared> | undefined
let sharedDb: TestDatabase

async function shared(): Promise<Shared> {
  sharedServer ??= (async () => {
    const db = await createDatabase()
    const server = await startServer({
      PHAROS_STORE_URL: db.url,
      PHAROS_AUTH_MODE: 'local',
      PHAROS_ADMIN_USERNAME: 'Admin',
      PHAROS_ADMIN_PASSWORD: adminPassword,
    })
    await seedUser(db.url, 'vera', viewerPassword, 'viewer')
    await seedUser(db.url, 'otto', operatorPassword, 'operator')
    return { baseUrl: server.baseUrl, output: server.output, database: db, stop: server.stop }
  })()
  const server = await sharedServer
  sharedDb = server.database
  await query(sharedDb.url, 'DELETE FROM sessions')
  return server
}

afterAll(async () => {
  if (sharedServer === undefined) return
  const server = (await sharedServer) as Shared & { stop: () => Promise<void> }
  await server.stop()
  await server.database.drop()
})

type Signed = { cookie: string; csrfToken: string }

async function signIn(baseUrl: string, username: string, password: string) {
  const csrf = await fetch(`${baseUrl}/api/auth/csrf`)
  const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, cookie: loginCookie },
    body: JSON.stringify({ username, password }),
  })
  return response
}

async function signedIn(baseUrl: string, username: string, password: string): Promise<Signed> {
  const response = await signIn(baseUrl, username, password)
  expect(response.status).toBe(200)
  const cookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const body = (await response.json()) as { csrfToken: string }
  return { cookie, csrfToken: body.csrfToken }
}

function post(baseUrl: string, path: string, who: Signed, withToken = true) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      cookie: who.cookie,
      'content-type': 'application/json',
      ...(withToken ? { 'x-csrf-token': who.csrfToken } : {}),
    },
    body: '{}',
  })
}

function secretFile(content: string) {
  const file = join(mkdtempSync(join(tmpdir(), 'dbos-ui-admin-')), 'secret')
  writeFileSync(file, content)
  return file
}

describe('the first admin', () => {
  it('is created from the environment, signs in, and the password never reaches a log', async () => {
    const server = await start(localSettings())
    const response = await signIn(server.baseUrl, 'admin', adminPassword)
    expect(response.status).toBe(200)
    expect(server.output()).toMatch(/created the first admin "admin"/)
    expect(server.output()).not.toContain(adminPassword)
  })

  it('is created from a password file', async () => {
    const settings = localSettings({ PHAROS_ADMIN_PASSWORD_FILE: secretFile('from-a-file-123\n') })
    delete (settings as Record<string, string | undefined>).PHAROS_ADMIN_PASSWORD
    const server = await start(settings)
    expect((await signIn(server.baseUrl, 'admin', 'from-a-file-123')).status).toBe(200)
  })

  it('is never changed by a later start, even with other values in the environment', async () => {
    const first = await start(localSettings())
    await first.stop()
    stoppers.length = 0
    const second = await start(
      localSettings({
        PHAROS_ADMIN_USERNAME: 'other',
        PHAROS_ADMIN_PASSWORD: 'another-password-9',
      }),
    )
    expect((await signIn(second.baseUrl, 'admin', adminPassword)).status).toBe(200)
    expect((await signIn(second.baseUrl, 'other', 'another-password-9')).status).toBe(401)
    expect(second.output()).not.toMatch(/created the first admin/)
    const users = await query<{ username: string }>(database.url, 'SELECT username FROM users')
    expect(users).toEqual([{ username: 'admin' }])
  })

  it('is created once when two instances with different admin names start on an empty store together', async () => {
    const [first, second] = await Promise.all([
      start(localSettings()),
      start(
        localSettings({
          PHAROS_ADMIN_USERNAME: 'other',
          PHAROS_ADMIN_PASSWORD: 'another-password-9',
        }),
      ),
    ])
    const users = await query<{ username: string }>(database.url, 'SELECT username FROM users')
    expect(users).toHaveLength(1)
    const created = [first, second].filter((server) =>
      /created the first admin/.test(server.output()),
    )
    expect(created).toHaveLength(1)
  })

  it('is required: local mode with no users and no admin settings refuses to start', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: database.url,
      PHAROS_AUTH_MODE: 'local',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/the store has no users.*PHAROS_ADMIN_USERNAME/)
  })

  it('refuses a password that is too short without printing it', async () => {
    const { status, output } = await runUntilExit(
      localSettings({ PHAROS_ADMIN_PASSWORD: 'short-pw' }),
    )
    expect(status).toBe(1)
    expect(output).toMatch(/at least 12 characters/)
    expect(output).not.toContain('short-pw')
  })
})

describe('signing in', () => {
  it('stores the password as a salted argon2id hash and never the password', async () => {
    await shared()
    const [row] = await query<{ password_hash: string }>(
      sharedDb.url,
      "SELECT password_hash FROM users WHERE username = 'admin'",
    )
    expect(row?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/)
    expect(row?.password_hash).not.toContain(adminPassword)
  })

  it('gives a wrong password and an unknown username the same status and the same body', async () => {
    const server = await shared()
    const wrong = await signIn(server.baseUrl, 'admin', 'not-the-password-1')
    const unknown = await signIn(server.baseUrl, 'nobody', 'not-the-password-1')
    expect(wrong.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(await wrong.json()).toEqual(await unknown.json())
  })

  it('throttles the sixth wrong password for one user and leaves another user alone', async () => {
    const server = await shared()
    await seedUser(sharedDb.url, 'tess', viewerPassword, 'viewer')
    for (let i = 0; i < 5; i++) {
      expect((await signIn(server.baseUrl, 'tess', 'not-the-password-1')).status).toBe(401)
    }
    const refused = await signIn(server.baseUrl, 'tess', viewerPassword)
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await signIn(server.baseUrl, 'vera', viewerPassword)).status).toBe(200)
  })

  it('keeps /health answering within a second under 50 concurrent wrong sign-ins', async () => {
    const server = await shared()
    const flood = Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        signIn(server.baseUrl, `flood${i}`, 'not-the-password-1'),
      ),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    const started = Date.now()
    const health = await fetch(`${server.baseUrl}/health`)
    expect(health.status).toBe(200)
    expect(Date.now() - started).toBeLessThan(1000)
    const statuses = (await flood).map((response) => response.status)
    expect(statuses.every((status) => status === 401 || status === 503)).toBe(true)
  })

  it('sets a Secure, HttpOnly, SameSite session cookie that holds no user data', async () => {
    const server = await shared()
    const response = await signIn(server.baseUrl, 'admin', adminPassword)
    const setCookie = response.headers.getSetCookie()
    expect(setCookie).toHaveLength(1)
    expect(setCookie[0]).toMatch(
      new RegExp(`^${cookieName}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; Secure; SameSite=Lax$`),
    )
    const sessions = await query<{ token_hash: string }>(
      sharedDb.url,
      "SELECT encode(token_hash, 'hex') AS token_hash FROM sessions",
    )
    expect(sessions).toHaveLength(1)
  })

  it('refuses a sign-in that lacks the sign-in token', async () => {
    const server = await shared()
    const response = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: adminPassword }),
    })
    expect(response.status).toBe(403)
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('signs out by deleting the session on the server', async () => {
    const server = await shared()
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    const out = await post(server.baseUrl, '/api/auth/logout', admin)
    expect(out.status).toBe(200)
    const after = await fetch(`${server.baseUrl}/api/auth/session`, {
      headers: { cookie: admin.cookie },
    })
    expect(((await after.json()) as { user: unknown }).user).toBeNull()
  })
})

describe('cross-site request forgery', () => {
  it('refuses a state-changing request without the token and accepts it with the token', async () => {
    const server = await shared()
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    const forged = await post(server.baseUrl, '/api/workflows/abc/cancel', admin, false)
    expect(forged.status).toBe(403)
    expect(((await forged.json()) as { error: string }).error).toBe('csrf')
    const wrong = await fetch(`${server.baseUrl}/api/workflows/abc/cancel`, {
      method: 'POST',
      headers: { cookie: admin.cookie, 'x-csrf-token': 'not-the-token' },
    })
    expect(wrong.status).toBe(403)
    const genuine = await post(server.baseUrl, '/api/workflows/abc/cancel', admin)
    expect(genuine.status).not.toBe(403)
    expect(genuine.status).not.toBe(401)
  })

  it('does not require the token for a read', async () => {
    const server = await shared()
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    const read = await fetch(`${server.baseUrl}/api/auth/session`, {
      headers: { cookie: admin.cookie },
    })
    expect(read.status).toBe(200)
  })
})

describe('session expiry', () => {
  async function ageSessions(hours: number, url = sharedDb.url) {
    await query(url, `UPDATE sessions SET last_seen_at = now() - interval '${hours} hours'`)
  }

  it('expires after 8 idle hours by default: an API call gets 401 and a page redirects to sign in with the wanted page kept', async () => {
    const server = await shared()
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    await ageSessions(9)
    const api = await fetch(`${server.baseUrl}/api/workflows`, {
      headers: { cookie: admin.cookie },
    })
    expect(api.status).toBe(401)
    const page = await fetch(`${server.baseUrl}/workflows?status=error`, {
      headers: { cookie: admin.cookie, accept: 'text/html' },
      redirect: 'manual',
    })
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toBe(
      `/login?next=${encodeURIComponent('/workflows?status=error')}`,
    )
  })

  it('stays valid inside the idle period and is extended by use', async () => {
    const server = await shared()
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    await ageSessions(7)
    const used = await fetch(`${server.baseUrl}/api/workflows`, {
      headers: { cookie: admin.cookie },
    })
    expect(used.status).toBe(409)
    await ageSessions(7)
    const again = await fetch(`${server.baseUrl}/api/workflows`, {
      headers: { cookie: admin.cookie },
    })
    expect(again.status).toBe(409)
  })

  it('is renewed by a user-initiated request but not by a request flagged as background polling', async () => {
    const server = await shared()
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    const idleSeconds = async () => {
      const [row] = await query<{ idle: number }>(
        sharedDb.url,
        'SELECT extract(epoch FROM now() - last_seen_at)::float AS idle FROM sessions',
      )
      return row?.idle ?? Number.NaN
    }
    await ageSessions(7)
    const polled = await fetch(`${server.baseUrl}/api/workflows`, {
      headers: { cookie: admin.cookie, 'x-background-poll': '1' },
    })
    expect(polled.status).toBe(409)
    expect(await idleSeconds()).toBeGreaterThan(7 * 3600 - 60)
    const used = await fetch(`${server.baseUrl}/api/workflows`, {
      headers: { cookie: admin.cookie },
    })
    expect(used.status).toBe(409)
    expect(await idleSeconds()).toBeLessThan(60)
  })

  it('does not let a background poll revive an expired session or skip the write token', async () => {
    const server = await shared()
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    const forged = await fetch(`${server.baseUrl}/api/workflows/abc/cancel`, {
      method: 'POST',
      headers: { cookie: admin.cookie, 'x-background-poll': '1' },
    })
    expect(forged.status).toBe(403)
    await ageSessions(9)
    const polled = await fetch(`${server.baseUrl}/api/workflows`, {
      headers: { cookie: admin.cookie, 'x-background-poll': '1' },
    })
    expect(polled.status).toBe(401)
  })

  it('uses the configured idle period', async () => {
    const server = await start(localSettings({ PHAROS_SESSION_IDLE_TIMEOUT_HOURS: '1' }))
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    await ageSessions(2, database.url)
    const api = await fetch(`${server.baseUrl}/api/workflows`, {
      headers: { cookie: admin.cookie },
    })
    expect(api.status).toBe(401)
  })

  it('ends a session older than the lifetime cap even if it was used a minute ago', async () => {
    const server = await start(localSettings({ PHAROS_SESSION_MAX_HOURS: '24' }))
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    await query(
      database.url,
      "UPDATE sessions SET created_at = now() - interval '25 hours', last_seen_at = now() - interval '1 minute'",
    )
    const api = await fetch(`${server.baseUrl}/api/workflows`, {
      headers: { cookie: admin.cookie },
    })
    expect(api.status).toBe(401)
  })

  it('keeps a session younger than the lifetime cap', async () => {
    const server = await start(localSettings({ PHAROS_SESSION_MAX_HOURS: '24' }))
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    await query(
      database.url,
      "UPDATE sessions SET created_at = now() - interval '23 hours', last_seen_at = now() - interval '1 minute'",
    )
    const view = await fetch(`${server.baseUrl}/api/auth/session`, {
      headers: { cookie: admin.cookie },
    })
    expect(((await view.json()) as { user: unknown }).user).not.toBeNull()
  })

  it('sends an unauthenticated page request to sign in and keeps the page', async () => {
    const server = await shared()
    const page = await fetch(`${server.baseUrl}/queues`, {
      headers: { accept: 'text/html' },
      redirect: 'manual',
    })
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toBe('/login?next=%2Fqueues')
  })
})

describe('roles are enforced on the server', () => {
  const operatorActions = [
    '/api/workflows/abc/cancel',
    '/api/workflows/abc/resume',
    '/api/workflows/abc/fork',
    '/api/workflows/abc/rewind',
    '/api/workflows/abc/messages',
    '/api/queues/q1/enqueue',
  ]
  const adminActions = [
    { method: 'DELETE', path: '/api/workflows/abc' },
    { method: 'POST', path: '/api/workflows/bulk-cancel' },
    { method: 'POST', path: '/api/queue-actions/unplanned' },
    { method: 'DELETE', path: '/api/queues/q1' },
    { method: 'POST', path: '/api/schedules' },
    { method: 'DELETE', path: '/api/schedules/nightly' },
    { method: 'POST', path: '/api/users' },
    { method: 'PUT', path: '/api/settings' },
  ]

  async function people() {
    const server = await shared()
    return {
      baseUrl: server.baseUrl,
      viewer: await signedIn(server.baseUrl, 'vera', viewerPassword),
      operator: await signedIn(server.baseUrl, 'otto', operatorPassword),
      admin: await signedIn(server.baseUrl, 'admin', adminPassword),
    }
  }

  function send(baseUrl: string, method: string, path: string, who: Signed) {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: { cookie: who.cookie, 'x-csrf-token': who.csrfToken },
    })
  }

  it('refuses a viewer every action by direct request and lets a viewer read', async () => {
    const { baseUrl, viewer } = await people()
    for (const path of operatorActions) {
      expect((await send(baseUrl, 'POST', path, viewer)).status, path).toBe(403)
    }
    for (const { method, path } of adminActions) {
      expect((await send(baseUrl, method, path, viewer)).status, `${method} ${path}`).toBe(403)
    }
    const read = await fetch(`${baseUrl}/api/workflows`, { headers: { cookie: viewer.cookie } })
    expect(read.status).toBe(409)
  })

  it('lets an operator act but refuses the admin actions', async () => {
    const { baseUrl, operator } = await people()
    for (const path of operatorActions) {
      expect((await send(baseUrl, 'POST', path, operator)).status, path).toBe(404)
    }
    for (const { method, path } of adminActions) {
      expect((await send(baseUrl, method, path, operator)).status, `${method} ${path}`).toBe(403)
    }
  })

  it('gates the schedule actions by role: operators pause, resume, trigger and backfill; the rest is admin only', async () => {
    const { baseUrl, viewer, operator, admin } = await people()
    for (const action of ['pause', 'resume', 'trigger', 'backfill']) {
      const path = `/api/schedule-actions/${action}`
      expect((await send(baseUrl, 'POST', path, viewer)).status, `viewer ${path}`).toBe(403)
      expect([401, 403], `operator ${path}`).not.toContain(
        (await send(baseUrl, 'POST', path, operator)).status,
      )
    }
    for (const action of ['delete', 'update', 'create']) {
      const path = `/api/schedule-actions/${action}`
      expect((await send(baseUrl, 'POST', path, viewer)).status, `viewer ${path}`).toBe(403)
      expect((await send(baseUrl, 'POST', path, operator)).status, `operator ${path}`).toBe(403)
      expect([401, 403], `admin ${path}`).not.toContain(
        (await send(baseUrl, 'POST', path, admin)).status,
      )
    }
  })

  it('lets an admin through every action', async () => {
    const { baseUrl, admin } = await people()
    for (const path of operatorActions) {
      expect((await send(baseUrl, 'POST', path, admin)).status, path).toBe(404)
    }
    const hasReadRoute = (a: { method: string; path: string }) =>
      a.method === 'POST' && a.path === '/api/schedules'
    for (const action of adminActions.filter((a) => a.path !== '/api/users' && !hasReadRoute(a))) {
      expect(
        (await send(baseUrl, action.method, action.path, admin)).status,
        `${action.method} ${action.path}`,
      ).toBe(404)
    }
    for (const action of adminActions.filter(hasReadRoute)) {
      const { status } = await send(baseUrl, action.method, action.path, admin)
      expect([401, 403], `${action.method} ${action.path}`).not.toContain(status)
    }
    expect((await send(baseUrl, 'POST', '/api/users', admin)).status).toBe(400)
  })

  it('refuses a viewer and an operator the admin-only screens and reads by direct GET', async () => {
    const { baseUrl, viewer, operator, admin } = await people()
    for (const path of ['/audit-log', '/api/audit', '/api/users', '/api/settings']) {
      for (const who of [viewer, operator]) {
        const response = await fetch(`${baseUrl}${path}`, {
          headers: { cookie: who.cookie, accept: 'text/html' },
        })
        expect(response.status, path).toBe(403)
      }
      const allowed = await fetch(`${baseUrl}${path}`, { headers: { cookie: admin.cookie } })
      expect(allowed.status, path).not.toBe(403)
      expect(allowed.status, path).not.toBe(401)
    }
  })

  it('refuses every action without a session', async () => {
    const { baseUrl } = await people()
    const response = await fetch(`${baseUrl}/api/workflows/abc/cancel`, { method: 'POST' })
    expect(response.status).toBe(401)
  })
})

describe('cookie handling', () => {
  it('signs the person out, without an error, when another app left an undecodable cookie', async () => {
    const server = await shared()
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    const mixed = await fetch(`${server.baseUrl}/api/auth/session`, {
      headers: { cookie: `other=%; ${admin.cookie}` },
    })
    expect(mixed.status).toBe(200)
    expect(((await mixed.json()) as { user: { username: string } }).user.username).toBe('admin')
    const broken = await fetch(`${server.baseUrl}/api/auth/session`, {
      headers: { cookie: `${cookieName}=%` },
    })
    expect(broken.status).toBe(200)
    expect(((await broken.json()) as { user: unknown }).user).toBeNull()
  })
})

describe('no-auth mode', () => {
  const settings = () => ({
    PHAROS_STORE_URL: database.url,
    PHAROS_AUTH_MODE: 'insecure-no-auth',
  })

  it('makes every request the anonymous admin and offers no sign-in', async () => {
    const server = await start(settings())
    const session = await fetch(`${server.baseUrl}/api/auth/session`)
    expect(await session.json()).toEqual({
      authMode: 'insecure-no-auth',
      user: { username: 'anonymous', role: 'admin' },
      csrfToken: null,
    })
    const action = await fetch(`${server.baseUrl}/api/workflows/abc/cancel`, { method: 'POST' })
    expect(action.status).toBe(404)
    const login = await fetch(`${server.baseUrl}/api/auth/login`, { method: 'POST' })
    expect(login.status).toBe(404)
  })

  it('renders the no-authentication banner on a page', async () => {
    const server = await start(settings())
    const html = await (
      await fetch(`${server.baseUrl}/`, { headers: { accept: 'text/html' } })
    ).text()
    expect(html).toContain('No authentication is active')
    expect(html).toContain('anonymous user acts as an admin')
  })

  it('shows no banner when accounts are on', async () => {
    const server = await shared()
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    const page = await fetch(`${server.baseUrl}/`, {
      headers: { cookie: admin.cookie, accept: 'text/html' },
    })
    const html = (await page.text()).replaceAll('<!-- -->', '')
    expect(html).not.toContain('No authentication is active')
    expect(html).toContain('admin · admin')
  })
})

describe('changing and resetting a password', () => {
  const newPassword = 'a-brand-new-password-1'

  function json(who: Signed, body: unknown) {
    return {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: who.cookie,
        'x-csrf-token': who.csrfToken,
      },
      body: JSON.stringify(body),
    }
  }

  async function userOf(baseUrl: string, who: Signed) {
    const view = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: who.cookie } })
    return ((await view.json()) as { user: unknown }).user
  }

  it('ends the other sessions of the user and stops the old password working', async () => {
    const server = await shared()
    await seedUser(sharedDb.url, 'pia', viewerPassword, 'viewer')
    const first = await signedIn(server.baseUrl, 'pia', viewerPassword)
    const second = await signedIn(server.baseUrl, 'pia', viewerPassword)
    const changed = await fetch(
      `${server.baseUrl}/api/auth/password`,
      json(second, { currentPassword: viewerPassword, newPassword }),
    )
    expect(changed.status).toBe(200)
    expect(await userOf(server.baseUrl, first)).toBeNull()
    expect(await userOf(server.baseUrl, second)).not.toBeNull()
    expect((await signIn(server.baseUrl, 'pia', viewerPassword)).status).toBe(401)
    expect((await signIn(server.baseUrl, 'pia', newPassword)).status).toBe(200)
  })

  it('refuses a change when the current password is wrong, and changes nothing', async () => {
    const server = await shared()
    await seedUser(sharedDb.url, 'quin', viewerPassword, 'viewer')
    const who = await signedIn(server.baseUrl, 'quin', viewerPassword)
    const refused = await fetch(
      `${server.baseUrl}/api/auth/password`,
      json(who, { currentPassword: 'not-the-password-1', newPassword }),
    )
    expect(refused.status).toBe(403)
    expect((await signIn(server.baseUrl, 'quin', viewerPassword)).status).toBe(200)
  })

  it("lets an admin reset a local password, ending all of that user's sessions", async () => {
    const server = await shared()
    await seedUser(sharedDb.url, 'rhea', viewerPassword, 'viewer')
    const rhea = await signedIn(server.baseUrl, 'rhea', viewerPassword)
    const admin = await signedIn(server.baseUrl, 'admin', adminPassword)
    const rows = await query<{ id: string }>(
      sharedDb.url,
      "SELECT id::text FROM users WHERE username = 'rhea'",
    )
    const reset = await fetch(`${server.baseUrl}/api/users/${rows[0]?.id}`, {
      ...json(admin, { password: newPassword }),
      method: 'PATCH',
    })
    expect(reset.status).toBe(200)
    expect(await userOf(server.baseUrl, rhea)).toBeNull()
    expect((await signIn(server.baseUrl, 'rhea', viewerPassword)).status).toBe(401)
    expect((await signIn(server.baseUrl, 'rhea', newPassword)).status).toBe(200)
  })

  it('replaces a hash made with a lower cost on the next sign-in', async () => {
    const server = await shared()
    const weak = await argon2Hash(viewerPassword, {
      algorithm: 2,
      memoryCost: 4096,
      timeCost: 2,
      parallelism: 1,
    })
    await query(
      sharedDb.url,
      `INSERT INTO users (username, password_hash, role) VALUES ('sol', '${weak}', 'viewer')`,
    )
    expect((await signIn(server.baseUrl, 'sol', viewerPassword)).status).toBe(200)
    const rows = await query<{ password_hash: string }>(
      sharedDb.url,
      "SELECT password_hash FROM users WHERE username = 'sol'",
    )
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/)
    expect((await signIn(server.baseUrl, 'sol', viewerPassword)).status).toBe(200)
  })
})

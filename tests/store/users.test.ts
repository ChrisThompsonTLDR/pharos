import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashPassword, verifyPassword } from '../../src/server/auth/password'
import { createDatabase, query, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const people = {
  vera: { password: 'viewer-password-123', role: 'viewer' },
  otto: { password: 'operator-password-123', role: 'operator' },
  second: { password: 'second-admin-password-1', role: 'admin' },
} as const

type Signed = { cookie: string; csrfToken: string }
type ApiUser = {
  id: string
  username: string
  role: string
  source: string
  disabled: boolean
}

let database: TestDatabase
let baseUrl: string
let stopServer: () => Promise<void>

beforeAll(async () => {
  database = await createDatabase()
  const server = await startServer({
    PHAROS_STORE_URL: database.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'Admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
  })
  baseUrl = server.baseUrl
  stopServer = server.stop
})

afterAll(async () => {
  await stopServer?.()
  await database?.drop()
})

async function sql(text: string) {
  return query<Record<string, string>>(database.url, text)
}

async function insertUser(username: string, password: string, role: string) {
  const hash = await hashPassword(password)
  const client = new pg.Client({ connectionString: database.url })
  await client.connect()
  try {
    await client.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
      username,
      hash,
      role,
    ])
  } finally {
    await client.end()
  }
}

async function insertOidcUser(username: string, role: string) {
  await sql(
    `INSERT INTO users (username, role, source, oidc_issuer, oidc_subject)
     VALUES ('${username}', '${role}', 'oidc', 'https://idp.example', 'sub-${username}')`,
  )
}

beforeEach(async () => {
  await sql(`DELETE FROM users WHERE username <> 'admin'`)
  await sql(`UPDATE users SET role = 'admin', disabled_at = NULL`)
  await sql('DELETE FROM sessions')
  await insertUser('vera', people.vera.password, 'viewer')
  await insertUser('otto', people.otto.password, 'operator')
})

async function signIn(username: string, password: string) {
  const csrf = await fetch(`${baseUrl}/api/auth/csrf`)
  const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  return fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, cookie: loginCookie },
    body: JSON.stringify({ username, password }),
  })
}

async function signedIn(username: string, password: string): Promise<Signed> {
  const response = await signIn(username, password)
  expect(response.status).toBe(200)
  const cookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const body = (await response.json()) as { csrfToken: string }
  return { cookie, csrfToken: body.csrfToken }
}

const asAdmin = () => signedIn('admin', adminPassword)

function call(who: Signed, method: string, path: string, body?: unknown) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      cookie: who.cookie,
      'x-csrf-token': who.csrfToken,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function call0(method: string, path: string, body?: unknown) {
  return (who: Signed) => call(who, method, path, body)
}

async function listUsers(who: Signed): Promise<ApiUser[]> {
  const response = await call(who, 'GET', '/api/users')
  expect(response.status).toBe(200)
  return ((await response.json()) as { users: ApiUser[] }).users
}

async function idOf(who: Signed, username: string): Promise<string> {
  const found = (await listUsers(who)).find((user) => user.username === username)
  if (found === undefined) throw new Error(`no user ${username}`)
  return found.id
}

async function sessionUser(who: Signed): Promise<{ username: string; role: string } | null> {
  const response = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: who.cookie } })
  return ((await response.json()) as { user: { username: string; role: string } | null }).user
}

async function message(response: Response): Promise<string> {
  return ((await response.json()) as { message: string }).message
}

describe('who may manage users', () => {
  it('refuses a viewer and an operator on every call and leaves the users unchanged', async () => {
    const admin = await asAdmin()
    const vera = await idOf(admin, 'vera')
    const before = await sql('SELECT username, role, disabled_at FROM users ORDER BY username')
    for (const who of [
      await signedIn('vera', people.vera.password),
      await signedIn('otto', people.otto.password),
    ]) {
      expect((await call(who, 'GET', '/api/users')).status).toBe(403)
      expect(
        (
          await call(who, 'POST', '/api/users', {
            username: 'mallory',
            password: 'mallory-password-1',
            role: 'admin',
          })
        ).status,
      ).toBe(403)
      expect((await call(who, 'PATCH', `/api/users/${vera}`, { role: 'admin' })).status).toBe(403)
      expect((await call(who, 'PATCH', `/api/users/${vera}`, { disabled: true })).status).toBe(403)
      expect((await call(who, 'DELETE', `/api/users/${vera}`)).status).toBe(403)
    }
    expect(await sql('SELECT username, role, disabled_at FROM users ORDER BY username')).toEqual(
      before,
    )
  })
})

describe('the trailing-slash form of the list', () => {
  it('is refused to a viewer and an operator and answered for an admin', async () => {
    for (const who of [
      await signedIn('vera', people.vera.password),
      await signedIn('otto', people.otto.password),
    ]) {
      expect((await call(who, 'GET', '/api/users/')).status).toBe(403)
    }
    expect((await call(await asAdmin(), 'GET', '/api/users/')).status).toBe(200)
  })
})

describe('listing', () => {
  it('shows local and OIDC users with role, source and state, and never a password hash', async () => {
    await insertOidcUser('olga', 'operator')
    const admin = await asAdmin()
    const response = await call(admin, 'GET', '/api/users')
    expect(await response.clone().text()).not.toContain('argon2')
    const users = ((await response.json()) as { users: ApiUser[] }).users
    expect(users.map((u) => [u.username, u.role, u.source, u.disabled])).toEqual([
      ['admin', 'admin', 'local', false],
      ['olga', 'operator', 'oidc', false],
      ['otto', 'operator', 'local', false],
      ['vera', 'viewer', 'local', false],
    ])
  })
})

describe('creating a user', () => {
  it('stores the password with the sign-in hashing and lets the person sign in with the role', async () => {
    const admin = await asAdmin()
    const created = await call(admin, 'POST', '/api/users', {
      username: '  Carol ',
      password: 'carol-password-123',
      role: 'operator',
    })
    expect(created.status).toBe(201)
    const [row] = await sql(
      `SELECT username, password_hash, role, source FROM users WHERE username = 'carol'`,
    )
    expect(row).toMatchObject({ username: 'carol', role: 'operator', source: 'local' })
    expect(row?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/)
    expect(await verifyPassword(row?.password_hash ?? '', 'carol-password-123')).toBe(true)
    const carol = await signedIn('carol', 'carol-password-123')
    expect(await sessionUser(carol)).toEqual({ username: 'carol', role: 'operator' })
  })

  it('refuses a duplicate username in any letter case and keeps one row', async () => {
    const admin = await asAdmin()
    const again = await call(admin, 'POST', '/api/users', {
      username: 'VERA',
      password: 'another-password-1',
      role: 'admin',
    })
    expect(again.status).toBe(409)
    expect(await message(again)).toBe('The username "vera" is already taken')
    expect(await sql(`SELECT role FROM users WHERE username = 'vera'`)).toEqual([
      { role: 'viewer' },
    ])
  })

  it.each([
    [{ username: '', password: 'valid-password-123', role: 'viewer' }, /username/i],
    [{ username: 'dave', password: 'short', role: 'viewer' }, /at least 12/],
    [{ username: 'dave', password: 'valid-password-123', role: 'owner' }, /role/i],
  ])('refuses invalid input %j with a message that says why', async (body, pattern) => {
    const admin = await asAdmin()
    const response = await call(admin, 'POST', '/api/users', body)
    expect(response.status).toBe(400)
    expect(await message(response)).toMatch(pattern)
    expect(await sql(`SELECT 1 FROM users WHERE username = 'dave'`)).toEqual([])
  })
})

describe('usernames', () => {
  it.each([
    ['a space inside', 'ann marie'],
    ['a tab', 'ann\tmarie'],
    ['a newline', 'ann\nmarie'],
    ['a control character', 'ann\u0007marie'],
    ['a non-ASCII letter', 'caf\u00e9'],
    ['a letter whose lower case is two characters', '\u0130stanbul'],
    ['a leading dot', '.hidden'],
    ['more than 64 characters', 'a'.repeat(65)],
  ])('refuses %s with a 400 and a message, and creates nothing', async (_name, username) => {
    const admin = await asAdmin()
    const before = await sql('SELECT count(*) AS n FROM users')
    const response = await call(admin, 'POST', '/api/users', {
      username,
      password: 'valid-password-123',
      role: 'viewer',
    })
    expect(response.status).toBe(400)
    expect(await message(response)).toMatch(/username/i)
    expect(await sql('SELECT count(*) AS n FROM users')).toEqual(before)
  })

  it('accepts 64 characters and the usual punctuation, stored in lower case', async () => {
    const admin = await asAdmin()
    for (const username of ['A'.repeat(64), 'Ann.Marie-O_Neil+ops@example.org']) {
      const response = await call(admin, 'POST', '/api/users', {
        username,
        password: 'valid-password-123',
        role: 'viewer',
      })
      expect(response.status, username).toBe(201)
      expect(
        await sql(`SELECT 1 FROM users WHERE username = '${username.toLowerCase()}'`),
      ).toHaveLength(1)
    }
  })

  it('refuses a username that is not text with a 400', async () => {
    const admin = await asAdmin()
    const response = await call(admin, 'POST', '/api/users', {
      username: 42,
      password: 'valid-password-123',
      role: 'viewer',
    })
    expect(response.status).toBe(400)
  })
})

describe('password sign-in', () => {
  it('is refused for an OIDC user, exactly as for an unknown user', async () => {
    await insertOidcUser('olga', 'operator')
    const oidc = await signIn('olga', 'oidc-placeholder-pw-1')
    const unknown = await signIn('nobody-here', 'oidc-placeholder-pw-1')
    expect(oidc.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(await oidc.json()).toEqual(await unknown.json())
  })

  it('cannot be given to a local user by marking it OIDC', async () => {
    await expect(sql(`UPDATE users SET source = 'oidc' WHERE username = 'vera'`)).rejects.toThrow(
      /users_source_identity_check/,
    )
  })
})

describe('OIDC users in the list', () => {
  it('refuses a new local user whose username an OIDC user holds, and keeps the OIDC row', async () => {
    await insertOidcUser('olga', 'operator')
    const admin = await asAdmin()
    const response = await call(admin, 'POST', '/api/users', {
      username: 'Olga',
      password: 'valid-password-123',
      role: 'admin',
    })
    expect(response.status).toBe(409)
    expect(await message(response)).toBe('The username "olga" is already taken')
    expect(await sql(`SELECT role, source FROM users WHERE username = 'olga'`)).toEqual([
      { role: 'operator', source: 'oidc' },
    ])
  })

  it('changes the role, disables, enables and deletes an OIDC user', async () => {
    await insertOidcUser('olga', 'operator')
    const admin = await asAdmin()
    const id = await idOf(admin, 'olga')
    expect((await call(admin, 'PATCH', `/api/users/${id}`, { role: 'viewer' })).status).toBe(200)
    expect((await call(admin, 'PATCH', `/api/users/${id}`, { disabled: true })).status).toBe(200)
    expect((await listUsers(admin)).find((u) => u.username === 'olga')).toMatchObject({
      role: 'viewer',
      source: 'oidc',
      disabled: true,
    })
    expect((await call(admin, 'PATCH', `/api/users/${id}`, { disabled: false })).status).toBe(200)
    expect((await call(admin, 'DELETE', `/api/users/${id}`)).status).toBe(200)
    expect((await listUsers(admin)).map((u) => u.username)).not.toContain('olga')
  })
})

describe('changing a role', () => {
  it('takes effect for the person at once, without signing in again', async () => {
    const admin = await asAdmin()
    const vera = await signedIn('vera', people.vera.password)
    const id = await idOf(admin, 'vera')
    const changed = await call(admin, 'PATCH', `/api/users/${id}`, { role: 'operator' })
    expect(changed.status).toBe(200)
    expect(await sessionUser(vera)).toEqual({ username: 'vera', role: 'operator' })
  })

  it('answers 404 for a user that does not exist', async () => {
    const admin = await asAdmin()
    expect((await call(admin, 'PATCH', '/api/users/999999', { role: 'viewer' })).status).toBe(404)
    expect((await call(admin, 'DELETE', '/api/users/999999')).status).toBe(404)
  })
})

describe('disabling and enabling', () => {
  it('ends the sessions at once, refuses sign-in, and enabling allows sign-in again', async () => {
    const admin = await asAdmin()
    const vera = await signedIn('vera', people.vera.password)
    const veraAgain = await signedIn('vera', people.vera.password)
    expect(await sessionUser(vera)).not.toBeNull()
    const id = await idOf(admin, 'vera')
    expect((await call(admin, 'PATCH', `/api/users/${id}`, { disabled: true })).status).toBe(200)
    expect(await sessionUser(vera)).toBeNull()
    expect(await sessionUser(veraAgain)).toBeNull()
    const refused = await signIn('vera', people.vera.password)
    expect(refused.status).toBe(403)
    expect(await message(refused)).toBe('This account is disabled; ask an admin to enable it')
    expect((await signIn('vera', 'a-wrong-password-1')).status).toBe(401)
    expect((await listUsers(admin)).find((u) => u.username === 'vera')?.disabled).toBe(true)
    expect((await call(admin, 'PATCH', `/api/users/${id}`, { disabled: false })).status).toBe(200)
    expect((await signIn('vera', people.vera.password)).status).toBe(200)
    expect(await sessionUser(vera)).toBeNull()
  })
})

describe('deleting a user', () => {
  it('ends the sessions at once, removes the user and never reuses the id', async () => {
    const admin = await asAdmin()
    const otto = await signedIn('otto', people.otto.password)
    const id = await idOf(admin, 'otto')
    expect((await call(admin, 'DELETE', `/api/users/${id}`)).status).toBe(200)
    expect(await sessionUser(otto)).toBeNull()
    expect((await signIn('otto', people.otto.password)).status).toBe(401)
    expect((await listUsers(admin)).map((u) => u.username)).not.toContain('otto')
    const recreated = await call(admin, 'POST', '/api/users', {
      username: 'otto',
      password: people.otto.password,
      role: 'operator',
    })
    expect(recreated.status).toBe(201)
    expect(await idOf(admin, 'otto')).not.toBe(id)
  })
})

describe('the last admin', () => {
  type Attempt = { method: string; path: (id: string) => string; body?: unknown }
  const refusals: Array<[string, Attempt]> = [
    ['deleted', { method: 'DELETE', path: (id) => `/api/users/${id}` }],
    ['disabled', { method: 'PATCH', path: (id) => `/api/users/${id}`, body: { disabled: true } }],
    ['demoted', { method: 'PATCH', path: (id) => `/api/users/${id}`, body: { role: 'operator' } }],
  ]

  it.each(refusals)(
    'cannot be %s, even by themself, and stays signed in as an admin',
    async (_name, attempt) => {
      const admin = await asAdmin()
      const response = await call(
        admin,
        attempt.method,
        attempt.path(await idOf(admin, 'admin')),
        attempt.body,
      )
      expect(response.status).toBe(409)
      expect(await message(response)).toMatch(/last admin/i)
      expect(await sessionUser(admin)).toEqual({ username: 'admin', role: 'admin' })
      expect(await sql(`SELECT role, disabled_at FROM users WHERE username = 'admin'`)).toEqual([
        { role: 'admin', disabled_at: null },
      ])
    },
  )

  it.each([
    ['demote', (id: string) => call0('PATCH', `/api/users/${id}`, { role: 'viewer' })],
    ['disable', (id: string) => call0('PATCH', `/api/users/${id}`, { disabled: true })],
  ])('keeps an admin when two admins %s each other at the same time', async (_name, attempt) => {
    await insertUser('second', people.second.password, 'admin')
    for (let round = 0; round < 5; round += 1) {
      await sql(
        `UPDATE users SET role = 'admin', disabled_at = NULL WHERE username IN ('admin', 'second')`,
      )
      const first = await asAdmin()
      const second = await signedIn('second', people.second.password)
      const firstId = await idOf(first, 'admin')
      const secondId = await idOf(first, 'second')
      const statuses = (
        await Promise.all([attempt(secondId)(first), attempt(firstId)(second)])
      ).map((response) => response.status)
      expect(
        statuses.filter((status) => status === 200),
        `round ${round}`,
      ).toHaveLength(1)
      const refused = statuses.find((status) => status !== 200)
      expect([401, 403, 409], `round ${round}`).toContain(refused)
      const left = await sql(
        `SELECT count(*) AS n FROM users WHERE role = 'admin' AND disabled_at IS NULL`,
      )
      expect(Number(left[0]?.n), `round ${round}`).toBe(1)
    }
  })

  it('does not count a disabled admin, so the one enabled admin is the last', async () => {
    await insertUser('second', people.second.password, 'admin')
    const admin = await asAdmin()
    const secondId = await idOf(admin, 'second')
    expect((await call(admin, 'PATCH', `/api/users/${secondId}`, { disabled: true })).status).toBe(
      200,
    )
    const response = await call(admin, 'DELETE', `/api/users/${await idOf(admin, 'admin')}`)
    expect(response.status).toBe(409)
    expect(await message(response)).toMatch(/last admin/i)
  })

  it('lets an admin demote their own account, and the other admin delete theirs only after another admin exists', async () => {
    await insertUser('second', people.second.password, 'admin')
    const admin = await asAdmin()
    const id = await idOf(admin, 'admin')
    expect((await call(admin, 'PATCH', `/api/users/${id}`, { role: 'viewer' })).status).toBe(200)
    expect(await sessionUser(admin)).toEqual({ username: 'admin', role: 'viewer' })
    const second = await signedIn('second', people.second.password)
    const refused = await call(second, 'DELETE', `/api/users/${await idOf(second, 'second')}`)
    expect(refused.status).toBe(409)
    expect((await call(second, 'PATCH', `/api/users/${id}`, { role: 'admin' })).status).toBe(200)
    expect(
      (await call(second, 'DELETE', `/api/users/${await idOf(second, 'second')}`)).status,
    ).toBe(200)
    expect(await sessionUser(second)).toBeNull()
  })
})

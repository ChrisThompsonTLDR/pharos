import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { verifyChain } from '../../src/server/audit/chain'
import { createDatabase, query, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const newUserPassword = 'new-user-password-12'

type Signed = { cookie: string; csrfToken: string }
type Entry = {
  action: string
  actor: string
  actor_id: string | null
  actor_role: string
  target_ids: string[]
  parameters: Record<string, unknown>
  outcome: string
}

let database: TestDatabase
let stop: () => Promise<void>
let baseUrl: string
let admin: Signed
let adminId: string
let pool: pg.Pool

beforeAll(async () => {
  database = await createDatabase()
  const server = await startServer({
    PHAROS_STORE_URL: database.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'Admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
  })
  baseUrl = server.baseUrl
  stop = server.stop
  const csrf = await fetch(`${baseUrl}/api/auth/csrf`)
  const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, cookie: loginCookie },
    body: JSON.stringify({ username: 'admin', password: adminPassword }),
  })
  const body = (await response.json()) as { csrfToken: string }
  admin = {
    cookie: (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? '',
    csrfToken: body.csrfToken,
  }
  adminId = (
    await query<{ id: string }>(database.url, "SELECT id::text FROM users WHERE username = 'admin'")
  )[0]?.id as string
  pool = new pg.Pool({ connectionString: database.url })
})

afterAll(async () => {
  await pool?.end()
  await stop?.()
  await database?.drop()
})

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      cookie: admin.cookie,
      'x-csrf-token': admin.csrfToken,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, json: (await response.json()) as Record<string, any> }
}

function entries(where = 'true') {
  return query<Entry>(
    database.url,
    `SELECT action, actor, actor_id::text, actor_role, target_ids, parameters, outcome
       FROM audit_log WHERE action LIKE 'user_%' AND ${where} ORDER BY id`,
  )
}

describe('changes to users are in the audit log', () => {
  it('writes one entry for each create, role change, disable, enable and delete', async () => {
    const created = await call('POST', '/api/users', {
      username: 'Gwen',
      password: newUserPassword,
      role: 'viewer',
    })
    expect(created.status).toBe(201)
    const id = created.json.user.id as string
    expect((await call('PATCH', `/api/users/${id}`, { role: 'admin' })).status).toBe(200)
    expect((await call('PATCH', `/api/users/${id}`, { disabled: true })).status).toBe(200)
    expect((await call('PATCH', `/api/users/${id}`, { disabled: false })).status).toBe(200)
    expect((await call('DELETE', `/api/users/${id}`)).status).toBe(200)

    const rows = await entries(`target_ids = ARRAY['${id}']::text[]`)
    expect(rows.map((row) => row.action)).toEqual([
      'user_create',
      'user_role',
      'user_disable',
      'user_enable',
      'user_delete',
    ])
    for (const row of rows) {
      expect(row).toMatchObject({
        actor: 'admin',
        actor_id: adminId,
        actor_role: 'admin',
        outcome: 'succeeded',
      })
    }
    expect(rows[0]?.parameters).toEqual({ username: 'gwen', role: 'viewer' })
    expect(rows[1]?.parameters).toEqual({ username: 'gwen', from: 'viewer', to: 'admin' })
    expect(rows[4]?.parameters).toEqual({ username: 'gwen', role: 'admin', source: 'local' })
  })

  it('writes one entry for an admin password reset and one for a user changing their own', async () => {
    const created = await call('POST', '/api/users', {
      username: 'Pia',
      password: newUserPassword,
      role: 'viewer',
    })
    const id = created.json.user.id as string
    const resetPassword = 'reset-password-for-pia-1'
    const ownPassword = 'pia-own-password-12345'
    expect((await call('PATCH', `/api/users/${id}`, { password: resetPassword })).status).toBe(200)

    const csrf = await fetch(`${baseUrl}/api/auth/csrf`)
    const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
    const { csrfToken } = (await csrf.json()) as { csrfToken: string }
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: loginCookie,
      },
      body: JSON.stringify({ username: 'pia', password: resetPassword }),
    })
    expect(login.status).toBe(200)
    const session = {
      cookie: (login.headers.getSetCookie()[0] ?? '').split(';')[0] ?? '',
      csrfToken: ((await login.json()) as { csrfToken: string }).csrfToken,
    }
    const changed = await fetch(`${baseUrl}/api/auth/password`, {
      method: 'POST',
      headers: {
        cookie: session.cookie,
        'x-csrf-token': session.csrfToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ currentPassword: resetPassword, newPassword: ownPassword }),
    })
    expect(changed.status).toBe(200)

    const rows = await entries(`target_ids = ARRAY['${id}']::text[]`)
    expect(rows.map((row) => [row.action, row.actor, row.actor_role])).toEqual([
      ['user_create', 'admin', 'admin'],
      ['user_password_reset', 'admin', 'admin'],
      ['user_password_change', 'pia', 'viewer'],
    ])
    expect(rows[1]?.parameters).toEqual({ username: 'pia' })
    expect(rows[2]?.parameters).toEqual({ username: 'pia' })
    const everything = JSON.stringify(await query(database.url, 'SELECT parameters FROM audit_log'))
    expect(everything).not.toContain(resetPassword)
    expect(everything).not.toContain(ownPassword)
  })

  it('writes no entry for a change that is refused, and none carries a password or a hash', async () => {
    const before = (await entries()).length
    const last = await call('PATCH', `/api/users/${adminId}`, { role: 'viewer' })
    expect(last.status).toBe(409)
    expect((await entries()).length).toBe(before)
    const everything = JSON.stringify(
      await query(database.url, 'SELECT parameters, message FROM audit_log'),
    )
    expect(everything).not.toContain(newUserPassword)
    expect(everything).not.toContain(adminPassword)
    expect(everything).not.toContain('argon2')
  })

  it('keeps the audit chain intact', async () => {
    expect((await verifyChain(pool)).state).toBe('intact')
  })
})

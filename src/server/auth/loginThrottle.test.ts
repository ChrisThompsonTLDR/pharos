import type pg from 'pg'
import { beforeAll, describe, expect, it } from 'vitest'
import { loginEndpoint } from './endpoints'
import { type AuthDeps, csrfHeader, loginCsrfCookie } from './gate'
import { hashPassword } from './password'
import { createSignInGuard } from './signInGuard'

const passwords: Record<string, string> = {
  admin: 'right-password-123',
  viewer: 'viewer-password-123',
}
const hashes: Record<string, string> = {}

beforeAll(async () => {
  for (const [name, password] of Object.entries(passwords)) {
    hashes[name] = await hashPassword(password)
  }
})

function depsFor(guard = createSignInGuard()): AuthDeps {
  const pool = {
    query: async (_sql: string, [name]: [string]) => ({
      rows:
        hashes[name] === undefined
          ? []
          : [
              {
                id: '1',
                username: name,
                password_hash: hashes[name],
                role: 'viewer',
                disabled: false,
              },
            ],
    }),
  }
  return {
    pool: pool as unknown as pg.Pool,
    authMode: 'local',
    sessionIdleTimeoutHours: 8,
    sessionMaxHours: 168,
    absentUserHash: '',
    signInGuard: guard,
    oidc: undefined,
    allowedHosts: [],
  }
}

function login(deps: AuthDeps, username: string, password: string) {
  return loginEndpoint(
    deps,
    new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `${loginCsrfCookie}=t`,
        [csrfHeader]: 't',
      },
      body: JSON.stringify({ username, password }),
    }),
  )
}

describe('local sign-in throttling', () => {
  it('answers 429 with Retry-After on the sixth attempt, even with the right password', async () => {
    const deps = depsFor()
    deps.absentUserHash = hashes.admin ?? ''
    for (let i = 0; i < 5; i++) {
      expect((await login(deps, 'admin', 'wrong-password-1')).status).toBe(401)
    }
    const refused = await login(deps, 'admin', passwords.admin ?? '')
    expect(refused.status).toBe(429)
    expect(refused.headers.get('retry-after')).toBe('30')
    expect(await refused.json()).toMatchObject({ error: 'too_many_attempts' })
  })

  it('leaves another user able to sign in', async () => {
    const deps = depsFor()
    deps.absentUserHash = hashes.admin ?? ''
    for (let i = 0; i < 6; i++) await login(deps, 'admin', 'wrong-password-1')
    expect((await login(deps, 'viewer', passwords.viewer ?? '')).status).toBe(200)
  })

  it('answers 503 with Retry-After rather than queueing checks past the cap', async () => {
    const deps = depsFor(createSignInGuard({ maxConcurrent: 2 }))
    deps.absentUserHash = hashes.admin ?? ''
    const statuses = (
      await Promise.all(
        Array.from({ length: 12 }, (_, i) => login(deps, `nobody${i}`, 'wrong-password-1')),
      )
    ).map((response) => response.status)
    expect(statuses.filter((s) => s === 401)).toHaveLength(2)
    expect(statuses.filter((s) => s === 503)).toHaveLength(10)
  })
})

import type pg from 'pg'
import { describe, expect, it } from 'vitest'
import { type AuthDeps, sessionCookie } from '../auth/gate'
import { createSignInGuard } from '../auth/signInGuard'
import { type ConnectionDeps, listEndpoint, principalFor, SessionEndedError } from './endpoints'

function depsWithoutSession(): ConnectionDeps {
  const auth: AuthDeps = {
    pool: { query: async () => ({ rows: [] }) } as unknown as pg.Pool,
    authMode: 'local',
    sessionIdleTimeoutHours: 8,
    sessionMaxHours: 168,
    absentUserHash: '',
    signInGuard: createSignInGuard(),
    oidc: undefined,
    allowedHosts: [],
  }
  return auth as ConnectionDeps
}

const request = new Request('http://localhost:3000/api/connections', {
  headers: { cookie: `${sessionCookie}=token-of-a-session-that-was-just-ended` },
})

describe('a session that ends after the gate let the request through', () => {
  it('is a session-ended error, not a plain error', async () => {
    await expect(principalFor(depsWithoutSession(), request)).rejects.toBeInstanceOf(
      SessionEndedError,
    )
  })

  it('answers 401 from an endpoint instead of throwing', async () => {
    const response = await listEndpoint(depsWithoutSession(), request)
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: 'unauthenticated' })
  })
})

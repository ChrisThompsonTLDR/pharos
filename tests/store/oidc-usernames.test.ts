import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { OidcIdentity } from '../../src/server/auth/oidc'
import { findOrCreateOidcUser } from '../../src/server/auth/oidc-users'
import { hashPassword } from '../../src/server/auth/password'
import { defaultMigrationsDir, openStore, type Store } from '../../src/server/store'
import { createDatabase, query, type TestDatabase } from './postgres'

let database: TestDatabase
let store: Store

beforeAll(async () => {
  database = await createDatabase()
  store = await openStore(database.url, defaultMigrationsDir, () => {})
  const client = new pg.Client({ connectionString: database.url })
  await client.connect()
  try {
    await client.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
      'admin',
      await hashPassword('local-admin-password-1'),
      'admin',
    ])
  } finally {
    await client.end()
  }
})

afterAll(async () => {
  await store?.close()
  await database?.drop()
})

function identity(overrides: Partial<OidcIdentity>): OidcIdentity {
  return {
    issuer: 'https://idp.example.com',
    subject: 'sub-1',
    email: undefined,
    emailVerified: false,
    preferredUsername: undefined,
    nextPath: '/',
    ...overrides,
  }
}

describe('naming a new OIDC user from a preferred_username', () => {
  it('never gives the bare name of an existing local user or a reserved one', async () => {
    for (const [subject, preferredUsername] of [
      ['sub-admin', 'admin'],
      ['sub-root', 'root'],
      ['sub-alice', 'alice'],
    ] as const) {
      await findOrCreateOidcUser(store.pool, identity({ subject, preferredUsername }), [])
    }
    const names = await query<{ username: string }>(
      database.url,
      "SELECT username FROM users WHERE source = 'oidc' ORDER BY username",
    )
    expect(names).toHaveLength(3)
    for (const { username } of names) {
      expect(username).toMatch(/^(admin|alice|root)\+[0-9a-f]{8}$/)
    }
    const local = await query<{ role: string }>(
      database.url,
      "SELECT role FROM users WHERE username = 'admin' AND source = 'local'",
    )
    expect(local).toEqual([{ role: 'admin' }])
  })

  it('keeps a verified email as the bare name', async () => {
    await findOrCreateOidcUser(
      store.pool,
      identity({ subject: 'sub-dana', email: 'dana@example.test', emailVerified: true }),
      [],
    )
    expect(
      await query(database.url, "SELECT 1 FROM users WHERE username = 'dana@example.test'"),
    ).toHaveLength(1)
  })
})

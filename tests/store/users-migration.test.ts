import { cpSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultMigrationsDir, migrateStore } from '../../src/server/store'
import { createDatabase, query, type TestDatabase } from './postgres'

const databases: TestDatabase[] = []

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.drop()))
})

const quiet = () => {}
const userManagement = '_user-management.sql'

function userManagementFile(): string {
  const found = readdirSync(defaultMigrationsDir).find((name) => name.endsWith(userManagement))
  if (found === undefined) {
    throw new Error('the user-management migration is not shipped')
  }
  return found
}

function migrationsDir(include: (name: string) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'dbos-ui-migrations-'))
  for (const name of readdirSync(defaultMigrationsDir).filter(include)) {
    cpSync(join(defaultMigrationsDir, name), join(dir, name))
  }
  return dir
}

describe('the user-management migration', () => {
  it('sorts after the migrations that create and change the users table', () => {
    const before = readdirSync(defaultMigrationsDir)
      .sort()
      .filter((name) => name < userManagementFile())
    expect(before.some((name) => name.endsWith('_local-auth.sql'))).toBe(true)
    expect(before.some((name) => name.endsWith('_oidc-sign-in.sql'))).toBe(true)
  })

  it('marks existing OIDC users as OIDC, keeps local users local, and then forbids a mismatch', async () => {
    const database = await createDatabase()
    databases.push(database)
    await migrateStore(
      database.url,
      migrationsDir((name) => name < userManagementFile()),
      quiet,
    )
    await query(
      database.url,
      `INSERT INTO users (username, password_hash, role) VALUES ('lena', 'x', 'viewer')`,
    )
    await query(
      database.url,
      `INSERT INTO users (username, role, oidc_issuer, oidc_subject)
       VALUES ('olga', 'viewer', 'https://idp.example', 'sub-1')`,
    )
    await migrateStore(database.url, defaultMigrationsDir, quiet)
    expect(
      await query(database.url, 'SELECT username, source FROM users ORDER BY username'),
    ).toEqual([
      { username: 'lena', source: 'local' },
      { username: 'olga', source: 'oidc' },
    ])
    await expect(
      query(database.url, `UPDATE users SET source = 'oidc' WHERE username = 'lena'`),
    ).rejects.toThrow(/users_source_identity_check/)
    await expect(
      query(database.url, `UPDATE users SET source = 'local' WHERE username = 'olga'`),
    ).rejects.toThrow(/users_source_identity_check/)
  })
})

import { cpSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultMigrationsDir, migrateStore, openStore, StoreError } from '../../src/server/store'
import { createDatabase, query, shippedMigrationNames, type TestDatabase } from './postgres'

const databases: TestDatabase[] = []

async function freshDatabase() {
  const database = await createDatabase()
  databases.push(database)
  return database
}

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.drop()))
})

function migrationsDir(...files: [name: string, sql: string][]) {
  const dir = mkdtempSync(join(tmpdir(), 'dbos-ui-migrations-'))
  for (const [name, sql] of files) {
    writeFileSync(join(dir, name), sql)
  }
  return dir
}

const quiet = () => {}

const usersMigration: [string, string] = [
  '1000000000001_users.sql',
  '-- Up Migration\nCREATE TABLE users (id int PRIMARY KEY);\n-- Down Migration\nDROP TABLE users;\n',
]
const sessionsMigration: [string, string] = [
  '1000000000002_sessions.sql',
  '-- Up Migration\nCREATE TABLE sessions (id int PRIMARY KEY);\n-- Down Migration\nDROP TABLE sessions;\n',
]

describe('the store', () => {
  it('creates its own tables from the shipped migrations on an empty database', async () => {
    const database = await freshDatabase()
    const store = await openStore(database.url, defaultMigrationsDir, quiet)
    await store.close()
    const rows = await query<{ key: string }>(database.url, 'SELECT key FROM store_meta')
    expect(rows).toEqual([{ key: 'store_created' }])
  })

  it('migrates again without changing anything when the store is current', async () => {
    const database = await freshDatabase()
    const recorded = () =>
      query<{ name: string }>(database.url, 'SELECT name FROM dbos_ui_migrations ORDER BY name')
    await migrateStore(database.url, defaultMigrationsDir, quiet)
    expect((await recorded()).map((row) => row.name)).toEqual(shippedMigrationNames())
    await migrateStore(database.url, defaultMigrationsDir, quiet)
    expect((await recorded()).map((row) => row.name)).toEqual(shippedMigrationNames())
  })

  it('applies a later migration added beside the earlier ones without editing them', async () => {
    const database = await freshDatabase()
    const dir = migrationsDir(usersMigration)
    await migrateStore(database.url, dir, quiet)
    writeFileSync(join(dir, sessionsMigration[0]), sessionsMigration[1])
    await migrateStore(database.url, dir, quiet)
    const tables = await query<{ tablename: string }>(
      database.url,
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('users', 'sessions') ORDER BY tablename",
    )
    expect(tables.map((row) => row.tablename)).toEqual(['sessions', 'users'])
    const recorded = await query<{ name: string }>(
      database.url,
      'SELECT name FROM dbos_ui_migrations ORDER BY id',
    )
    expect(recorded.map((row) => row.name)).toEqual([
      '1000000000001_users',
      '1000000000002_sessions',
    ])
  })

  it.each([
    [
      '1000000000003_audit.mjs',
      "export const up = (pgm) => { pgm.sql('CREATE TABLE audit (id int PRIMARY KEY)') }\n",
    ],
    [
      '1000000000003_audit.cjs',
      "exports.up = (pgm) => { pgm.sql('CREATE TABLE audit (id int PRIMARY KEY)') }\n",
    ],
    [
      '1000000000003_audit.js',
      "export const up = (pgm) => { pgm.sql('CREATE TABLE audit (id int PRIMARY KEY)') }\n",
    ],
    [
      '1000000000003_audit.ts',
      "export const up = (pgm: { sql(s: string): void }) => { pgm.sql('CREATE TABLE audit (id int PRIMARY KEY)') }\n",
    ],
  ] as [string, string][])(
    'starts again against a store migrated with %s',
    async (name, source) => {
      const database = await freshDatabase()
      const dir = migrationsDir(usersMigration, [name, source])
      await migrateStore(database.url, dir, quiet)
      await migrateStore(database.url, dir, quiet)
      const recorded = await query<{ name: string }>(
        database.url,
        'SELECT name FROM dbos_ui_migrations ORDER BY id',
      )
      expect(recorded.map((row) => row.name)).toEqual([
        '1000000000001_users',
        '1000000000003_audit',
      ])
    },
  )

  it('refuses a store whose recorded version is newer than the app knows', async () => {
    const database = await freshDatabase()
    await migrateStore(database.url, migrationsDir(usersMigration, sessionsMigration), quiet)
    const older = migrationsDir(usersMigration)
    await expect(migrateStore(database.url, older, quiet)).rejects.toThrow(StoreError)
    await expect(migrateStore(database.url, older, quiet)).rejects.toThrow(
      /newer version.*1000000000002_sessions/,
    )
  })

  it('refuses to run when the store is unreachable and does not print the password', async () => {
    const failure = migrateStore(
      'postgres://dbos_ui:hunter2@127.0.0.1:1/dbos_ui',
      defaultMigrationsDir,
      quiet,
    )
    await expect(failure).rejects.toThrow(/PHAROS_STORE_URL is unreachable/)
    await expect(failure).rejects.not.toThrow(/hunter2/)
  })

  it('rolls back every pending migration when one fails', async () => {
    const database = await freshDatabase()
    const dir = migrationsDir(usersMigration, [
      '1000000000002_broken.sql',
      '-- Up Migration\nCREATE TABLE broken (\n',
    ])
    await expect(migrateStore(database.url, dir, quiet)).rejects.toThrow(
      /migrating the store failed/,
    )
    const tables = await query<{ tablename: string }>(
      database.url,
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'users'",
    )
    expect(tables).toEqual([])
  })

  it('refuses when the migrations directory is missing', async () => {
    const database = await freshDatabase()
    await expect(migrateStore(database.url, '/nonexistent/migrations', quiet)).rejects.toThrow(
      /migrations directory \/nonexistent\/migrations does not exist/,
    )
  })

  it('ships migrations that can be copied elsewhere and still apply', async () => {
    const database = await freshDatabase()
    const copy = mkdtempSync(join(tmpdir(), 'dbos-ui-copy-'))
    cpSync(defaultMigrationsDir, copy, { recursive: true })
    await migrateStore(database.url, copy, quiet)
  })
})

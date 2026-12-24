import { randomBytes } from 'node:crypto'
import { cpSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultMigrationsDir, migrateStore, openStore, StoreError } from '../../src/server/store'
import { adminUrl, createDatabase, query, shippedMigrationNames } from './postgres'

const quiet = () => {}
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

type Setup = {
  migrateUrl: string
  runtimeUrl: string
  superUrl: string
  owner: string
  app: string
}

function withRole(base: string, role: string, password: string): string {
  const url = new URL(base)
  url.username = role
  url.password = password
  return url.toString()
}

async function twoRoles(databaseOwner: 'migrator' | 'runtime' = 'migrator'): Promise<Setup> {
  const suffix = randomBytes(5).toString('hex')
  const owner = `store_migrator_${suffix}`
  const app = `store_runtime_${suffix}`
  const ownerPassword = `pw-${randomBytes(9).toString('hex')}`
  const appPassword = `pw-${randomBytes(9).toString('hex')}`
  const database = await createDatabase()
  const name = new URL(database.url).pathname.slice(1)
  const admin = adminUrl().toString()
  await query(admin, `CREATE ROLE ${owner} LOGIN PASSWORD '${ownerPassword}' NOSUPERUSER`)
  await query(admin, `CREATE ROLE ${app} LOGIN PASSWORD '${appPassword}' NOSUPERUSER`)
  await query(
    admin,
    `ALTER DATABASE ${name} OWNER TO ${databaseOwner === 'migrator' ? owner : app}`,
  )
  cleanups.push(async () => {
    await database.drop()
    await query(admin, `DROP ROLE IF EXISTS ${owner}`)
    await query(admin, `DROP ROLE IF EXISTS ${app}`)
  })
  return {
    migrateUrl: withRole(database.url, owner, ownerPassword),
    runtimeUrl: withRole(database.url, app, appPassword),
    superUrl: database.url,
    owner,
    app,
  }
}

async function failure(url: string, sql: string): Promise<string | null> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query(sql)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  } finally {
    await client.end()
  }
}

async function can(setup: Setup, table: string, privilege: string): Promise<boolean> {
  const rows = await query<{ allowed: boolean }>(
    setup.superUrl,
    `SELECT has_table_privilege('${setup.app}', 'public.${table}', '${privilege}') AS allowed`,
  )
  return rows[0]?.allowed === true
}

describe('a store with a separate migrator role', () => {
  it('migrates as the owner, and the runtime role only reads and appends to audit_log', async () => {
    const setup = await twoRoles()
    const store = await openStore(setup.runtimeUrl, defaultMigrationsDir, quiet, setup.migrateUrl)
    try {
      const owner = await query<{ tableowner: string }>(
        setup.superUrl,
        "SELECT tableowner FROM pg_tables WHERE tablename = 'audit_log'",
      )
      expect(owner).toEqual([{ tableowner: setup.owner }])

      await store.pool.query(
        "INSERT INTO audit_log (actor, actor_role, action, outcome) VALUES ('a', 'admin', 'probe', 'succeeded')",
      )
      const written = await store.pool.query('SELECT chain_seq, row_hash FROM audit_log')
      expect(written.rows).toHaveLength(1)
      expect(written.rows[0].row_hash).not.toBeNull()

      expect(await can(setup, 'audit_log', 'SELECT')).toBe(true)
      expect(await can(setup, 'audit_log', 'INSERT')).toBe(true)
      for (const privilege of ['UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) {
        expect(await can(setup, 'audit_log', privilege), privilege).toBe(false)
      }
      expect(await can(setup, 'users', 'INSERT')).toBe(true)
      expect(await can(setup, 'users', 'UPDATE')).toBe(true)
      expect(await can(setup, 'dbos_ui_migrations', 'UPDATE')).toBe(false)
    } finally {
      await store.close()
    }
  })

  it('refuses the statements that would weaken the audit log from the runtime role', async () => {
    const setup = await twoRoles()
    const store = await openStore(setup.runtimeUrl, defaultMigrationsDir, quiet, setup.migrateUrl)
    await store.close()
    const refused = [
      "UPDATE audit_log SET message = 'x'",
      'DELETE FROM audit_log',
      'TRUNCATE audit_log',
      'ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_change',
      'ALTER TABLE audit_log DISABLE TRIGGER ALL',
      'ALTER TABLE audit_log ALTER COLUMN message TYPE text USING $$x$$',
      'DROP TABLE audit_log',
      'DROP TRIGGER audit_log_zz_chain ON audit_log',
    ]
    for (const statement of refused) {
      expect(await failure(setup.runtimeUrl, statement), statement).toMatch(
        /permission denied|must be owner/,
      )
    }
    // A GRANT or REVOKE by a role without the grant option does not raise: Postgres
    // issues a WARNING and changes nothing, so the outcome is read from the privileges.
    for (const privilege of ['UPDATE', 'DELETE', 'TRUNCATE']) {
      await failure(setup.runtimeUrl, `GRANT ${privilege} ON audit_log TO ${setup.app}`)
      expect(await can(setup, 'audit_log', privilege), `GRANT ${privilege}`).toBe(false)
    }
    await failure(setup.runtimeUrl, `REVOKE INSERT ON audit_log FROM ${setup.app}`)
    expect(await can(setup, 'audit_log', 'INSERT')).toBe(true)
    const remaining = await query<{ n: number }>(
      setup.superUrl,
      'SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = $$audit_log$$::regclass AND NOT tgisinternal AND tgenabled = $$O$$',
    )
    expect(remaining[0]?.n).toBeGreaterThanOrEqual(4)
  })

  it('applies the migrations a later version adds to a store the migrator already built', async () => {
    const setup = await twoRoles()
    const early = mkdtempSync(join(tmpdir(), 'dbos-ui-early-'))
    const shipped = readdirSync(defaultMigrationsDir).sort()
    for (const file of shipped.slice(0, 7)) {
      cpSync(join(defaultMigrationsDir, file), join(early, file))
    }
    await migrateStore(setup.migrateUrl, early, quiet)
    const store = await openStore(setup.runtimeUrl, defaultMigrationsDir, quiet, setup.migrateUrl)
    try {
      const recorded = await query<{ name: string }>(
        setup.superUrl,
        'SELECT name FROM dbos_ui_migrations ORDER BY name',
      )
      expect(recorded.map((row) => row.name)).toEqual(shippedMigrationNames())
      expect(await can(setup, 'audit_log', 'INSERT')).toBe(true)
      expect(await can(setup, 'audit_log', 'UPDATE')).toBe(false)
    } finally {
      await store.close()
    }
  })

  it('refuses to start when the runtime role owns audit_log', async () => {
    const setup = await twoRoles('runtime')
    await migrateStore(setup.runtimeUrl, defaultMigrationsDir, quiet)
    await expect(
      openStore(setup.runtimeUrl, defaultMigrationsDir, quiet, setup.migrateUrl),
    ).rejects.toThrow(StoreError)
    await expect(
      openStore(setup.runtimeUrl, defaultMigrationsDir, quiet, setup.migrateUrl),
    ).rejects.toThrow(new RegExp(`${setup.app}.*owns audit_log`))
  })

  it('refuses to start when the runtime role is a member of the owner role', async () => {
    const setup = await twoRoles()
    await migrateStore(setup.migrateUrl, defaultMigrationsDir, quiet)
    await query(setup.superUrl, `GRANT ${setup.owner} TO ${setup.app}`)
    await expect(
      openStore(setup.runtimeUrl, defaultMigrationsDir, quiet, setup.migrateUrl),
    ).rejects.toThrow(/member of .*owner/)
  })

  it('refuses to start when the runtime role is a superuser', async () => {
    const setup = await twoRoles()
    await expect(
      openStore(setup.superUrl, defaultMigrationsDir, quiet, setup.migrateUrl),
    ).rejects.toThrow(/superuser/)
  })
})

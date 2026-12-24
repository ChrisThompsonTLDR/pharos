import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { runner } from 'node-pg-migrate'
import pg from 'pg'

export class StoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StoreError'
  }
}

export type Store = {
  pool: pg.Pool
  close(): Promise<void>
}

export const migrationsTable = 'dbos_ui_migrations'
export const defaultMigrationsDir = join(process.cwd(), 'migrations')

const connectTimeoutMs = 5000

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const migrationExtensions = ['.sql', '.js', '.ts', '.cjs', '.mjs', '.cts', '.mts']

function migrationName(file: string): string {
  const extension = migrationExtensions.find((candidate) => file.endsWith(candidate))
  if (extension === undefined || file.startsWith('.')) {
    return ''
  }
  return file.slice(0, -extension.length)
}

function knownMigrations(dir: string): string[] {
  if (!existsSync(dir)) {
    throw new StoreError(`the migrations directory ${dir} does not exist`)
  }
  const names = readdirSync(dir)
    .map(migrationName)
    .filter((name) => name !== '')
  return [...new Set(names)].sort()
}

async function connect(
  storeUrl: string,
  log: (message: string) => void,
  setting = 'PHAROS_STORE_URL',
): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString: storeUrl,
    connectionTimeoutMillis: connectTimeoutMs,
  })
  client.on('error', (error) => log(`store migration connection error: ${reason(error)}`))
  try {
    await client.connect()
  } catch (error) {
    throw new StoreError(`the store at ${setting} is unreachable: ${reason(error)}`)
  }
  return client
}

async function refuseNewerStore(client: pg.Client, known: string[]): Promise<void> {
  const table = await client.query<{ present: boolean }>(
    'SELECT to_regclass($1) IS NOT NULL AS present',
    [`public.${migrationsTable}`],
  )
  if (table.rows[0]?.present !== true) {
    return
  }
  const recorded = await client.query<{ name: string }>(
    `SELECT name FROM public.${migrationsTable} ORDER BY id`,
  )
  const unknown = recorded.rows.map((row) => row.name).filter((name) => !known.includes(name))
  if (unknown.length > 0) {
    throw new StoreError(
      `the store was migrated by a newer version of this app (it records ${unknown.join(', ')}, which this version does not know); run the newer version or restore the store`,
    )
  }
}

export async function migrateStore(
  storeUrl: string,
  migrationsDir: string,
  log: (message: string) => void,
  setting = 'PHAROS_STORE_URL',
): Promise<void> {
  const known = knownMigrations(migrationsDir)
  const client = await connect(storeUrl, log, setting)
  try {
    await refuseNewerStore(client, known)
    try {
      await runner({
        dbClient: client,
        dir: migrationsDir,
        migrationsTable,
        direction: 'up',
        checkOrder: true,
        singleTransaction: true,
        advisoryLockMode: 'wait',
        logger: { info: log, warn: log, error: log },
      })
    } catch (error) {
      throw new StoreError(`migrating the store failed: ${reason(error)}`)
    }
  } finally {
    await client.end()
  }
}

type RuntimeRole = { name: string; superuser: boolean }

async function runtimeRole(client: pg.Client): Promise<RuntimeRole> {
  const found = await client.query<{ name: string; superuser: boolean }>(
    'SELECT current_user AS name, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser',
  )
  const row = found.rows[0]
  if (row === undefined) {
    throw new StoreError('the runtime role of PHAROS_STORE_URL cannot be read')
  }
  return row
}

async function auditLogOwner(client: pg.Client): Promise<string | null> {
  const found = await client.query<{ owner: string }>(
    "SELECT tableowner AS owner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'audit_log'",
  )
  return found.rows[0]?.owner ?? null
}

async function refuseUnsafeRuntimeRole(
  client: pg.Client,
  role: RuntimeRole,
  requireTable: boolean,
): Promise<void> {
  if (role.superuser) {
    throw new StoreError(
      `the runtime role "${role.name}" of PHAROS_STORE_URL is a superuser, which can change anything in the store; with PHAROS_STORE_MIGRATE_URL set, use a role that is not`,
    )
  }
  const owner = await auditLogOwner(client)
  if (owner === null) {
    if (requireTable) {
      throw new StoreError('the store has no audit_log table after its migrations')
    }
    return
  }
  if (owner === role.name) {
    throw new StoreError(
      `the runtime role "${role.name}" owns audit_log, so it could alter or drop it; with PHAROS_STORE_MIGRATE_URL set, only the migrator role may own the store's tables (move them first: see "A separate migrator role" in the README)`,
    )
  }
  const member = await client.query<{ member: boolean }>(
    "SELECT pg_has_role(current_user, $1, 'MEMBER') AS member",
    [owner],
  )
  if (member.rows[0]?.member === true) {
    throw new StoreError(
      `the runtime role "${role.name}" is a member of the owner role "${owner}", so it has the owner's rights on audit_log; remove that membership`,
    )
  }
}

async function grantRuntimeRole(migrator: pg.Client, role: RuntimeRole): Promise<void> {
  const name = migrator.escapeIdentifier(role.name)
  await migrator.query('BEGIN')
  try {
    for (const statement of [
      `GRANT USAGE ON SCHEMA public TO ${name}`,
      `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${name}`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${name}`,
      `REVOKE ALL ON public.audit_log FROM ${name}`,
      `GRANT SELECT, INSERT ON public.audit_log TO ${name}`,
      `REVOKE ALL ON public.${migrationsTable} FROM ${name}`,
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${name}`,
    ]) {
      await migrator.query(statement)
    }
    await migrator.query('COMMIT')
  } catch (error) {
    await migrator.query('ROLLBACK')
    throw new StoreError(
      `granting the runtime role "${role.name}" its rights on the store failed: ${reason(error)}`,
    )
  }
}

async function migrateWithSeparateRole(
  storeUrl: string,
  migrateUrl: string,
  migrationsDir: string,
  log: (message: string) => void,
): Promise<void> {
  const runtime = await connect(storeUrl, log)
  try {
    const role = await runtimeRole(runtime)
    await refuseUnsafeRuntimeRole(runtime, role, false)
    await migrateStore(migrateUrl, migrationsDir, log, 'PHAROS_STORE_MIGRATE_URL')
    await refuseUnsafeRuntimeRole(runtime, role, true)
    const migrator = await connect(migrateUrl, log, 'PHAROS_STORE_MIGRATE_URL')
    try {
      await grantRuntimeRole(migrator, role)
    } finally {
      await migrator.end()
    }
    log(`store: the runtime role "${role.name}" reads and appends to audit_log only`)
  } finally {
    await runtime.end()
  }
}

export async function openStore(
  storeUrl: string,
  migrationsDir: string,
  log: (message: string) => void,
  migrateUrl?: string,
): Promise<Store> {
  if (migrateUrl === undefined) {
    await migrateStore(storeUrl, migrationsDir, log)
  } else {
    await migrateWithSeparateRole(storeUrl, migrateUrl, migrationsDir, log)
  }
  const pool = new pg.Pool({
    connectionString: storeUrl,
    connectionTimeoutMillis: connectTimeoutMs,
  })
  pool.on('error', (error) => log(`store connection error: ${reason(error)}`))
  return { pool, close: () => pool.end() }
}

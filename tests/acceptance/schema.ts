import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { allMigrations } from '@dbos-inc/dbos-sdk/internal/sysdb_migrations/internal/migrations'
import { runSysMigrationsPg } from '@dbos-inc/dbos-sdk/internal/sysdb_migrations/migration_runner'
import pg from 'pg'

const run = promisify(execFile)

export const acceptanceSchemaVersion = 132

export type SchemaDump = { pre: string; post: string; version: number }

export function databaseUrl(adminUrl: string, database: string): string {
  const url = new URL(adminUrl)
  url.pathname = `/${database}`
  return url.toString()
}

export async function recreateDatabase(adminUrl: string, database: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl(adminUrl, 'postgres') })
  await client.connect()
  try {
    await client.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await client.query(`CREATE DATABASE "${database}"`)
  } finally {
    await client.end()
  }
}

function withoutRestrictLines(sql: string): string {
  return sql.replace(/^\\(un)?restrict .*$/gm, '')
}

export async function dumpSdkSchema(
  adminUrl: string,
  pgDump: string,
  version: number,
): Promise<SchemaDump> {
  const migrations = allMigrations('dbos')
  if (migrations.length < version) {
    throw new Error(
      `the installed DBOS SDK defines ${migrations.length} migrations, so schema version ${version} cannot be built from it`,
    )
  }
  const source = 'dbos_schema_src'
  await recreateDatabase(adminUrl, source)
  const client = new pg.Client({ connectionString: databaseUrl(adminUrl, source) })
  await client.connect()
  try {
    const applied = await runSysMigrationsPg(client, migrations.slice(0, version), 'dbos', {
      onWarn: (message) => {
        if (message !== 'Running DBOS system database migrations...') {
          throw new Error(`the SDK migration runner warned: ${message}`)
        }
      },
    })
    if (applied.toVersion !== version) {
      throw new Error(`the SDK migrations ended at ${applied.toVersion}, not ${version}`)
    }
  } finally {
    await client.end()
  }
  const dump = async (section: 'pre-data' | 'post-data'): Promise<string> => {
    const url = new URL(databaseUrl(adminUrl, source))
    const { stdout } = await run(
      pgDump,
      [
        '--schema-only',
        '--no-owner',
        '--no-privileges',
        '--schema=dbos',
        `--section=${section}`,
        '--host',
        url.hostname,
        '--port',
        url.port,
        '--username',
        decodeURIComponent(url.username),
        '--dbname',
        source,
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    )
    return withoutRestrictLines(stdout)
  }
  return { pre: await dump('pre-data'), post: await dump('post-data'), version }
}

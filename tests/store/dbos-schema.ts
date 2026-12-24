import { allMigrations } from '@dbos-inc/dbos-sdk/internal/sysdb_migrations/internal/migrations'
import { runSysMigrationsPg } from '@dbos-inc/dbos-sdk/internal/sysdb_migrations/migration_runner'
import pg from 'pg'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import { DbosDatabase, withAdmin } from './dbos'
import { type Cluster, createDatabase } from './postgres'

export const declaredSchemaVersions: readonly number[] = [
  125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142,
]

export function windowVersions(): number[] {
  const versions: number[] = []
  for (let v = supportedSchemaVersions.min; v <= supportedSchemaVersions.max; v += 1) {
    versions.push(v)
  }
  return versions
}

export function sdkMigrationsThrough(version: number) {
  const all = allMigrations('dbos')
  if (version > all.length) {
    throw new Error(
      `the installed DBOS SDK defines ${all.length} migrations, so schema version ${version} cannot be built from it`,
    )
  }
  return all.slice(0, version)
}

export async function createRealDbosDatabase(
  version: number,
  cluster: Cluster = 'PHAROS_TEST_DBOS_PG_URL',
): Promise<DbosDatabase> {
  const database = await createDatabase(cluster)
  const name = new URL(database.url).pathname.slice(1)
  const dbos = new DbosDatabase(database, name, version, cluster)
  const client = new pg.Client({ connectionString: database.url })
  await client.connect()
  try {
    const applied = await runSysMigrationsPg(client, sdkMigrationsThrough(version), 'dbos', {
      onWarn: (message) => {
        if (message !== 'Running DBOS system database migrations...') {
          throw new Error(
            `the SDK migration runner warned while building schema ${version}, so the database is not the one the SDK defines: ${message}`,
          )
        }
      },
    })
    if (applied.toVersion !== version) {
      throw new Error(
        `the SDK migrations ended at ${applied.toVersion} for a database meant to be at ${version}`,
      )
    }
  } finally {
    await client.end()
  }
  await dbos.admin((c) => c.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`))
  return dbos
}

export async function recordedSchemaVersion(dbos: DbosDatabase): Promise<number[]> {
  const rows = await withAdmin(dbos.adminDatabaseUrl, (c) =>
    c.query<{ version: string }>('SELECT version FROM dbos.dbos_migrations'),
  )
  return rows.rows.map((row) => Number(row.version))
}

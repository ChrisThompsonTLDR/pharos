import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'

export type Cluster = 'PHAROS_TEST_PG_URL' | 'PHAROS_TEST_DBOS_PG_URL' | 'PHAROS_TEST_OTHER_PG_URL'

export function adminUrl(cluster: Cluster = 'PHAROS_TEST_PG_URL'): URL {
  const value = process.env[cluster]
  if (value === undefined || value === '') {
    throw new Error(
      `${cluster} must point at a Postgres server the tests may create databases on; PHAROS_TEST_PG_URL (the app store) and PHAROS_TEST_DBOS_PG_URL (the DBOS databases) must both be set`,
    )
  }
  return new URL(value)
}

// pg's Pool.end() resolves before its clients' sockets have closed, so a client the test already ended can still be mid-disconnect when DROP DATABASE ... WITH (FORCE) terminates its backend; that client then emits an unhandled 57P01 error. Waiting for the sessions to go first lets every ended client finish disconnecting; FORCE stays for sessions a test deliberately left open.
async function waitForSessionsToEnd(admin: pg.Client, name: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const open = await admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [name],
    )
    if (open.rows[0]?.n === 0 || Date.now() > deadline) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

export type TestDatabase = { url: string; drop(): Promise<void> }

export async function createDatabase(
  cluster: Cluster = 'PHAROS_TEST_PG_URL',
  name = `dbos_ui_test_${randomUUID().replaceAll('-', '')}`,
): Promise<TestDatabase> {
  const admin = new pg.Client({ connectionString: adminUrl(cluster).toString() })
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE ${name}`)
  } finally {
    await admin.end()
  }
  const url = adminUrl(cluster)
  url.pathname = `/${name}`
  return {
    url: url.toString(),
    async drop() {
      const client = new pg.Client({ connectionString: adminUrl(cluster).toString() })
      await client.connect()
      try {
        await waitForSessionsToEnd(client, name)
        await client.query(`DROP DATABASE ${name} WITH (FORCE)`)
      } finally {
        await client.end()
      }
    },
  }
}

export async function query<T extends pg.QueryResultRow>(url: string, sql: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return (await client.query<T>(sql)).rows
  } finally {
    await client.end()
  }
}

export function shippedMigrationNames(): string[] {
  return readdirSync(join(process.cwd(), 'migrations'))
    .filter((file) => file.endsWith('.sql'))
    .map((file) => file.slice(0, -'.sql'.length))
    .sort()
}

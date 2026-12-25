import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { checkConnection } from '../../src/server/dbos/check'
import { readIndexCoverage } from '../../src/server/dbos/read'
import { closeReadPools } from '../../src/server/dbos/session'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import { createDbosDatabase, type DbosDatabase, type TestRole } from './dbos'
import { adminUrl } from './postgres'

const root = join(import.meta.dirname, '..', '..')
const rolesDoc = readFileSync(join(root, 'docs', 'database-roles.md'), 'utf8')
const recipesDoc = readFileSync(join(root, 'docs', 'index-recipes.md'), 'utf8')

function sqlBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) => match[1] as string)
}

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '')
}

const [readBlock, writeBlock, connectBlock] = sqlBlocks(rolesDoc) as [string, string, string]
const [recipeBlock, prefixBlock, extensionBlock, trigramBlock] = sqlBlocks(recipesDoc) as [
  string,
  string,
  string,
  string,
]

const created: DbosDatabase[] = []

async function database(version: number, workflowTables = false): Promise<DbosDatabase> {
  const made = await createDbosDatabase(version, { workflowTables })
  created.push(made)
  return made
}

afterAll(async () => {
  await closeReadPools()
  await Promise.all(created.map((made) => made.drop()))
}, 240_000)

type Names = { read: string; write: string; password: string }

function names(): Names {
  const suffix = randomBytes(5).toString('hex')
  return {
    read: `pharos_ro_${suffix}`,
    write: `pharos_rw_${suffix}`,
    password: `pw-${randomBytes(9).toString('hex')}`,
  }
}

function localized(sql: string, used: Names, database: string, version: number): string[] {
  return statements(sql)
    .filter((statement) => version >= 131 || !statement.includes('dbos.external_objects'))
    .map((statement) =>
      statement
        .replaceAll('pharos_ro', used.read)
        .replaceAll('pharos_rw', used.write)
        .replaceAll('<secret>', used.password)
        .replaceAll('<database>', database),
    )
}

async function apply(db: DbosDatabase, sql: string[]): Promise<void> {
  await db.admin(async (client) => {
    for (const statement of sql) {
      await client.query(statement)
    }
  })
}

function roleOf(db: DbosDatabase, name: string, password: string): TestRole {
  const url = adminUrl(db.cluster)
  url.username = name
  url.password = password
  url.pathname = `/${db.name}`
  const role = { name, password, url: url.toString() }
  db.roles.push(role)
  return role
}

describe('the SQL of docs/database-roles.md, applied to a fresh database', () => {
  it.each([125, 130, 131, 132, supportedSchemaVersions.max])(
    'passes the connection check at schema %i',
    async (version) => {
      const db = await database(version)
      const used = names()
      const read = roleOf(db, used.read, used.password)
      const write = roleOf(db, used.write, used.password)
      await apply(db, [
        ...localized(readBlock, used, db.name, version),
        ...localized(writeBlock, used, db.name, version),
        ...localized(connectBlock, used, db.name, version),
      ])

      const pair = await checkConnection({ readUrl: read.url, writeUrl: write.url })
      expect(pair.failures).toEqual([])
      expect(pair.ok).toBe(true)
      expect(pair.schemaVersion).toBe(version)
    },
  )

  it('passes for one role that holds both documented sets without the two ALTER ROLE lines, and that role can write', async () => {
    const db = await database(132, true)
    const used = names()
    const role = roleOf(db, used.read, used.password)
    const both = { ...used, write: used.read }
    await apply(db, [
      ...localized(readBlock, both, db.name, 132).filter((s) => !s.startsWith('ALTER ROLE')),
      ...localized(writeBlock, both, db.name, 132).filter((s) => !s.startsWith('CREATE ROLE')),
      ...localized(connectBlock, both, db.name, 132),
    ])
    const report = await checkConnection({ readUrl: null, writeUrl: role.url })
    expect(report.failures).toEqual([])
    expect(report.ok).toBe(true)

    const client = new pg.Client({ connectionString: role.url })
    await client.connect()
    try {
      expect((await client.query('SHOW default_transaction_read_only')).rows[0]).toEqual({
        default_transaction_read_only: 'off',
      })
      await client.query("INSERT INTO dbos.workflow_status (workflow_uuid) VALUES ('docs-probe')")
      const stored = await client.query(
        "SELECT workflow_uuid FROM dbos.workflow_status WHERE workflow_uuid = 'docs-probe'",
      )
      expect(stored.rowCount).toBe(1)
    } finally {
      await client.end()
    }
  })

  it('shows why the two ALTER ROLE lines are skipped: with them even a granted INSERT fails', async () => {
    const db = await database(132, true)
    const used = names()
    const role = roleOf(db, used.read, used.password)
    const both = { ...used, write: used.read }
    await apply(db, [
      ...localized(readBlock, both, db.name, 132),
      ...localized(writeBlock, both, db.name, 132).filter((s) => !s.startsWith('CREATE ROLE')),
      ...localized(connectBlock, both, db.name, 132),
    ])
    const client = new pg.Client({ connectionString: role.url })
    await client.connect()
    try {
      await expect(
        client.query("INSERT INTO dbos.workflow_status (workflow_uuid) VALUES ('docs-probe')"),
      ).rejects.toThrow(/read-only transaction/)
    } finally {
      await client.end()
    }
  })

  it('names the missing write grants when the read-only set is the only credential', async () => {
    const db = await database(132)
    const used = names()
    const role = roleOf(db, used.read, used.password)
    await apply(db, [
      ...localized(readBlock, used, db.name, 132),
      ...localized(connectBlock.replace(', pharos_rw', ''), used, db.name, 132),
    ])
    const report = await checkConnection({ readUrl: null, writeUrl: role.url })
    expect(report.ok).toBe(false)
    expect(report.failures.map((failure) => failure.name)).toContain('missing-privilege')
  })
})

describe('the DDL of docs/index-recipes.md, applied to a fresh database', () => {
  it.each([
    ['the documented names', 'pharos_ws_'],
    ['the names of earlier releases', 'dbosui_ws_'],
  ])(
    'is recognized with %s: name, executor, version and user, not status or queue',
    async (_names, prefix) => {
      const db = await database(132, true)
      await apply(db, statements(recipeBlock.replaceAll('pharos_ws_', prefix)))
      const built = await db.admin((client) =>
        client.query<{ indexname: string }>(
          "SELECT indexname FROM pg_indexes WHERE schemaname = 'dbos' AND starts_with(indexname, $1)",
          [prefix],
        ),
      )
      expect(built.rows).toHaveLength(6)
      const used = names()
      const read = roleOf(db, used.read, used.password)
      await apply(db, [
        ...localized(readBlock, used, db.name, 132),
        ...localized(connectBlock.replace(', pharos_rw', ''), used, db.name, 132),
      ])

      const found = await readIndexCoverage(read.url, { statementTimeoutMs: 10_000, poolSize: 2 })
      expect(found.coverage).toEqual({
        name: 'full',
        applicationVersion: 'full',
        executor: 'full',
        user: 'set-values',
      })
      expect(found.prefix).toEqual({ name: false, id: false })
    },
  )

  it('lifts nothing from the status and queue recipes alone', async () => {
    const db = await database(132, true)
    await apply(
      db,
      statements(recipeBlock).filter(
        (statement) => statement.includes('(status,') || statement.includes('(queue_name,'),
      ),
    )
    const used = names()
    const read = roleOf(db, used.read, used.password)
    await apply(db, [
      ...localized(readBlock, used, db.name, 132),
      ...localized(connectBlock.replace(', pharos_rw', ''), used, db.name, 132),
    ])
    const found = await readIndexCoverage(read.url, { statementTimeoutMs: 10_000, poolSize: 2 })
    expect(Object.values(found.coverage)).toEqual(['none', 'none', 'none', 'none'])
  })

  it('serves a prefix search with the two documented prefix indexes', async () => {
    const db = await database(132, true)
    await apply(db, statements(prefixBlock))
    const used = names()
    const read = roleOf(db, used.read, used.password)
    await apply(db, [
      ...localized(readBlock, used, db.name, 132),
      ...localized(connectBlock.replace(', pharos_rw', ''), used, db.name, 132),
    ])
    const found = await readIndexCoverage(read.url, { statementTimeoutMs: 10_000, poolSize: 2 })
    expect(found.prefix).toEqual({ name: true, id: true })
  })

  it('serves a contains-search with the documented extension and trigram index', async () => {
    const db = await database(132, true)
    await apply(db, [...statements(extensionBlock), ...statements(trigramBlock)])
    const used = names()
    const read = roleOf(db, used.read, used.password)
    await apply(db, [
      ...localized(readBlock, used, db.name, 132),
      ...localized(connectBlock.replace(', pharos_rw', ''), used, db.name, 132),
    ])
    const found = await readIndexCoverage(read.url, { statementTimeoutMs: 10_000, poolSize: 2 })
    expect(found.trigram).toBe(true)
  })
})

import { writeFileSync } from 'node:fs'
import pg from 'pg'
import {
  type ChunkStatement,
  chunkStatements,
  fixtureStatements,
  functionsSql,
  metaStatements,
} from './generator-sql.ts'
import {
  buildSettingsFor,
  classifyPostData,
  firstWave,
  type PostItem,
  runPool,
  weightOf,
} from './postdata.ts'
import { acceptanceSchemaVersion, databaseUrl, dumpSdkSchema, recreateDatabase } from './schema.ts'

import { Timeline } from './timeline.ts'

const started = Date.now()

function log(message: string): void {
  console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(8)}s] ${message}`)
}

function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set`)
  }
  return value
}

function wholeNumber(name: string): number {
  const value = Number(required(name))
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive whole number`)
  }
  return value
}

const adminUrl = required('ACCEPT_ADMIN_URL')
const database = required('ACCEPT_DB')
const rows = wholeNumber('ACCEPT_ROWS')
const thin = wholeNumber('ACCEPT_THIN')
const chunk = wholeNumber('ACCEPT_CHUNK')
const workers = wholeNumber('ACCEPT_WORKERS')
const pgDump = required('ACCEPT_PG_DUMP')
const factsFile = required('ACCEPT_LOAD_FILE')
const loadUrl = databaseUrl(adminUrl, database)

async function connect(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: loadUrl })
  await client.connect()
  await client.query('SET synchronous_commit = off')
  await client.query("SET default_toast_compression = 'lz4'")
  return client
}

async function runStatement(task: ChunkStatement, from: number, to: number): Promise<void> {
  const client = await connect()
  try {
    const began = Date.now()
    const result = await client.query(task.sql)
    log(
      `rows ${from}-${to} ${task.table}: ${result.rowCount} rows in ${((Date.now() - began) / 1000).toFixed(1)}s`,
    )
  } finally {
    await client.end()
  }
}

async function loadAll(): Promise<void> {
  const statusChunks: { task: ChunkStatement; from: number; to: number }[] = []
  const others: { task: ChunkStatement; from: number; to: number }[] = []
  for (let from = 0; from < rows; from += chunk) {
    const to = Math.min(from + chunk, rows)
    for (const task of chunkStatements(from, to, thin)) {
      if (task.table === 'workflow_status') {
        statusChunks.push({ task, from, to })
      } else {
        others.push({ task, from, to })
      }
    }
  }
  const failures: unknown[] = []
  const statusWorker = async () => {
    for (const { task, from, to } of statusChunks) {
      await runStatement(task, from, to)
    }
  }
  const pull = async () => {
    for (;;) {
      const next = others.shift()
      if (next === undefined) {
        return
      }
      await runStatement(next.task, next.from, next.to)
    }
  }
  await Promise.all(
    [statusWorker, ...Array.from({ length: workers }, () => pull)].map((work) =>
      work().catch((error: unknown) => {
        failures.push(error)
        others.length = 0
        statusChunks.length = 0
      }),
    ),
  )
  if (failures.length > 0) {
    throw failures[0]
  }
}

const timeline = new Timeline(required('ACCEPT_TIMELINE_FILE'))
const buildSessions = wholeNumber('ACCEPT_BUILD_SESSIONS')

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log(`the data step was stopped by ${signal} during the phase: ${timeline.current ?? 'none'}`)
    process.exit(143)
  })
}

async function timed<T>(phase: string, work: () => Promise<T>): Promise<T> {
  log(`phase begins: ${phase}`)
  timeline.begin(phase)
  const result = await work()
  timeline.end()
  log(`phase ends: ${phase} (${timeline.entries.at(-1)?.seconds.toFixed(1)}s)`)
  return result
}

async function buildStatement(item: PostItem): Promise<void> {
  const settings = buildSettingsFor(item.table)
  const client = await connect()
  try {
    await client.query(`SET maintenance_work_mem = '${settings.memory}'`)
    await client.query(`SET max_parallel_maintenance_workers = ${settings.workers}`)
    const began = Date.now()
    await client.query(item.sql)
    const seconds = (Date.now() - began) / 1000
    timeline.record(`${item.kind} on ${item.table}: ${item.label}`, seconds)
    log(`  ${item.label} ... ${seconds.toFixed(1)}s`)
  } finally {
    await client.end()
  }
}

async function applyPostData(post: string): Promise<void> {
  const items = classifyPostData(post)
  const { ready, after, last } = firstWave(items)
  await timed('post-data: keys and indexes, in parallel sessions', () =>
    runPool(
      ready,
      buildSessions,
      (item) => weightOf(item.table),
      async (item) => {
        await buildStatement(item)
        if (item.kind !== 'constraint') {
          return []
        }
        const unlocked = after.get(item.table) ?? []
        after.delete(item.table)
        return unlocked
      },
    ),
  )
  await timed('post-data: foreign keys marked NOT VALID', async () => {
    for (const item of last) {
      await buildStatement(item)
    }
  })
  log(`post-data statements applied: ${items.length}`)
}

async function vacuumAll(): Promise<void> {
  const admin = await connect()
  let tables: { relname: string }[]
  try {
    const found = await admin.query<{ relname: string }>(
      "SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'dbos'::regnamespace AND c.relkind = 'r' ORDER BY pg_total_relation_size(c.oid) DESC",
    )
    tables = found.rows
  } finally {
    await admin.end()
  }
  await runPool(
    tables,
    buildSessions,
    (table) => tables.length - tables.indexOf(table),
    async ({ relname }) => {
      const client = await connect()
      try {
        const began = Date.now()
        await client.query(`VACUUM (ANALYZE) dbos."${relname}"`)
        timeline.record(`vacuum analyze ${relname}`, (Date.now() - began) / 1000)
      } finally {
        await client.end()
      }
      return []
    },
  )
}

async function main(): Promise<void> {
  const schema = await timed(
    `building the SDK schema at version ${acceptanceSchemaVersion} and dumping it`,
    () => dumpSdkSchema(adminUrl, pgDump, acceptanceSchemaVersion),
  )
  await recreateDatabase(adminUrl, database)
  const client = await connect()
  try {
    const clock = await client.query<{ now_ms: string }>(
      'SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms',
    )
    const nowMs = Number(clock.rows[0]?.now_ms)
    if (!Number.isSafeInteger(nowMs)) {
      throw new Error('the database clock did not answer')
    }
    log(`pre-data DDL, now_ms=${nowMs}`)
    await client.query(schema.pre)
    await client.query(functionsSql)
    await client.query('INSERT INTO loadtest.params VALUES ($1, $2, $3)', [rows, nowMs, thin])
    await timed(`load ${rows} workflow_status rows and their detail rows`, loadAll)
    await timed('fixtures and small tables', async () => {
      for (const statement of fixtureStatements(nowMs)) {
        await client.query(statement)
      }
      await client.query('INSERT INTO dbos.dbos_migrations (version) VALUES ($1)', [schema.version])
      for (const statement of metaStatements(nowMs)) {
        await client.query(statement)
      }
    })
    await applyPostData(schema.post)
    await timed('VACUUM (ANALYZE) of every table, in parallel sessions', vacuumAll)
    writeFileSync(
      factsFile,
      `${JSON.stringify({ rows, thin, nowMs, schemaVersion: schema.version })}\n`,
    )
    timeline.finish()
    log('done')
  } finally {
    await client.end()
  }
}

await main()

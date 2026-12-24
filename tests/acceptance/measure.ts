import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import {
  type ContainsResult,
  containsShapes,
  type MeasureConfig,
  type MeasureResults,
  measureConfigs,
  renderMeasureMarkdown,
  type WriteResult,
} from './measure-plan.ts'
import { databaseUrl } from './schema.ts'
import { percentile } from './stats.ts'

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
    throw new Error(`${name} must be a whole number of at least 1`)
  }
  return value
}

const url = databaseUrl(required('ACCEPT_ADMIN_URL'), required('ACCEPT_DB'))
const facts = JSON.parse(readFileSync(required('ACCEPT_LOAD_FILE'), 'utf8')) as {
  rows: number
  nowMs: number
}
const outDir = required('MEASURE_OUT')
const workflows = wholeNumber('MEASURE_WORKFLOWS')
const writers = wholeNumber('MEASURE_WRITERS')
const rounds = wholeNumber('MEASURE_ROUNDS')
const reps = wholeNumber('MEASURE_REPS')
const deadline = started + wholeNumber('MEASURE_BUDGET_MINUTES') * 60_000
const statementTimeoutMs = 10_000

async function connect(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  return client
}

function indexName(statement: string): string {
  const name = /INDEX CONCURRENTLY (\w+) ON/.exec(statement)?.[1]
  if (name === undefined) {
    throw new Error(`no index name in: ${statement}`)
  }
  return name
}

function checkBudget(): void {
  if (Date.now() > deadline) {
    throw new Error('the measurement budget ran out before every round finished')
  }
}

async function buildIndexes(admin: pg.Client, config: MeasureConfig): Promise<number> {
  const began = Date.now()
  for (const statement of config.indexes) {
    await admin.query(statement)
  }
  return (Date.now() - began) / 1000
}

async function indexBytes(admin: pg.Client, config: MeasureConfig): Promise<number> {
  let total = 0
  for (const statement of config.indexes) {
    const size = await admin.query<{ bytes: string }>(
      `SELECT pg_relation_size('dbos.${indexName(statement)}')::text AS bytes`,
    )
    total += Number(size.rows[0]?.bytes)
  }
  return total
}

async function dropIndexes(admin: pg.Client, config: MeasureConfig): Promise<void> {
  for (const statement of config.indexes) {
    await admin.query(`DROP INDEX CONCURRENTLY dbos.${indexName(statement)}`)
  }
}

const insertSql = `INSERT INTO dbos.workflow_status (workflow_uuid, status, name, authenticated_user, executor_id,
  created_at, updated_at, application_version, application_id, recovery_attempts, queue_name, priority, owner_xid,
  serialization, was_forked_from, application_name, creator_xid)
  VALUES ($1, 'ENQUEUED', $2, $3, $4, $5, $5, $6, '', 0, $7, 0, gen_random_uuid()::text, 'py_pickle', false,
  'orders', gen_random_uuid()::text)`
const startSql = `UPDATE dbos.workflow_status SET status = 'PENDING', executor_id = $2, started_at_epoch_ms = $3,
  updated_at = $3, recovery_attempts = recovery_attempts + 1 WHERE workflow_uuid = $1`
const finishSql = `UPDATE dbos.workflow_status SET status = 'SUCCESS', completed_at = $2, updated_at = $2
  WHERE workflow_uuid = $1`

async function timedQuery(
  client: pg.Client,
  sink: number[],
  sql: string,
  values: unknown[],
): Promise<void> {
  const began = performance.now()
  const result = await client.query(sql, values)
  sink.push(performance.now() - began)
  if (result.rowCount !== 1) {
    throw new Error(`a measured statement touched ${result.rowCount} rows, not 1`)
  }
}

async function writeWorkload(
  admin: pg.Client,
  config: MeasureConfig,
  round: number,
  buildSeconds: number,
  sizeBytes: number,
): Promise<WriteResult> {
  const inserts: number[] = []
  const updates: number[] = []
  const perWriter = Math.ceil(workflows / writers)
  const lsn = async () =>
    (await admin.query<{ lsn: string }>('SELECT pg_current_wal_lsn()::text AS lsn')).rows[0]
      ?.lsn as string
  const walBefore = await lsn()
  const began = performance.now()
  await Promise.all(
    Array.from({ length: writers }, async (_, writer) => {
      const client = await connect()
      try {
        for (let k = 0; k < perWriter; k++) {
          const id = `measure-${config.id}-${round}-${writer}-${k}`
          const now = Date.now()
          const name = `wf_${String(k % 300).padStart(3, '0')}`
          const user = k % 5 === 0 ? `user_${k % 500}` : null
          const executor = `measure-exec-${writer}`
          const queue = k % 2 === 0 ? 'orders' : null
          await timedQuery(client, inserts, insertSql, [
            id,
            name,
            user,
            executor,
            now,
            'measure-version',
            queue,
          ])
          await timedQuery(client, updates, startSql, [id, executor, Date.now()])
          await timedQuery(client, updates, finishSql, [id, Date.now()])
        }
      } finally {
        await client.end()
      }
    }),
  )
  const seconds = (performance.now() - began) / 1000
  const walAfter = await lsn()
  const walBytes = Number(
    (
      await admin.query<{ bytes: string }>('SELECT pg_wal_lsn_diff($1, $2)::text AS bytes', [
        walAfter,
        walBefore,
      ])
    ).rows[0]?.bytes,
  )
  const total = perWriter * writers
  return {
    config: config.id,
    round,
    buildSeconds,
    sizeBytes,
    workflowsPerSecond: total / seconds,
    insertP50: percentile(inserts, 0.5),
    insertP95: percentile(inserts, 0.95),
    updateP50: percentile(updates, 0.5),
    updateP95: percentile(updates, 0.95),
    walBytesPerWorkflow: walBytes / total,
  }
}

async function removeMeasuredRows(admin: pg.Client): Promise<void> {
  await admin.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid LIKE 'measure-%'")
  await admin.query('VACUUM (ANALYZE) dbos.workflow_status')
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`)
}

async function containsWorkload(
  admin: pg.Client,
  config: string,
  into: Map<string, ContainsResult>,
): Promise<void> {
  await admin.query(`SET statement_timeout = ${statementTimeoutMs}`)
  const sql = `SELECT workflow_uuid FROM dbos.workflow_status
    WHERE created_at >= $1 AND created_at < $2 AND name ILIKE $3 ORDER BY created_at DESC LIMIT 50`
  for (const shape of containsShapes) {
    const key = `${shape.label}/${shape.range}`
    const entry = into.get(`${config}|${key}`) ?? { config, shape: key, samples: [], timeouts: 0 }
    into.set(`${config}|${key}`, entry)
    const values = [facts.nowMs - shape.rangeMs, facts.nowMs + 1, `%${escapeLike(shape.text)}%`]
    for (let rep = 0; rep < reps + 1; rep++) {
      const began = performance.now()
      try {
        await admin.query(sql, values)
      } catch (error) {
        if ((error as { code?: string }).code !== '57014') {
          throw error
        }
        if (rep > 0) {
          entry.timeouts += 1
          entry.samples.push(statementTimeoutMs)
        }
        continue
      }
      if (rep > 0) {
        entry.samples.push(performance.now() - began)
      }
    }
  }
  await admin.query('RESET statement_timeout')
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const admin = await connect()
  const write: WriteResult[] = []
  const containsByKey = new Map<string, ContainsResult>()
  const save = () => {
    const results: MeasureResults = {
      rows: facts.rows,
      workflows,
      writers,
      rounds,
      write,
      contains: [...containsByKey.values()],
    }
    writeFileSync(join(outDir, 'measure.json'), `${JSON.stringify(results, null, 2)}\n`)
    writeFileSync(join(outDir, 'measure.md'), renderMeasureMarkdown(results))
  }
  try {
    await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm')
    await admin.query("SET maintenance_work_mem = '768MB'")
    const present = await admin.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM dbos.workflow_status',
    )
    log(`workflow_status holds ${present.rows[0]?.count} rows`)
    for (let round = 1; round <= rounds; round++) {
      for (const config of measureConfigs) {
        checkBudget()
        const buildSeconds = await buildIndexes(admin, config)
        const sizeBytes = await indexBytes(admin, config)
        if (config.id === 'sdk' || config.id === 'trigram') {
          await containsWorkload(admin, config.id, containsByKey)
        }
        const result = await writeWorkload(admin, config, round, buildSeconds, sizeBytes)
        write.push(result)
        log(
          `round ${round} ${config.id}: ${result.workflowsPerSecond.toFixed(0)} workflows/s, insert p95 ${result.insertP95.toFixed(2)} ms, update p95 ${result.updateP95.toFixed(2)} ms, ${result.walBytesPerWorkflow.toFixed(0)} WAL bytes per workflow, build ${buildSeconds.toFixed(1)} s, ${(sizeBytes / 1e6).toFixed(0)} MB`,
        )
        await dropIndexes(admin, config)
        await removeMeasuredRows(admin)
        save()
      }
    }
    save()
    log('done')
  } finally {
    await admin.end()
  }
}

await main()

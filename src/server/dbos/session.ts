import pg from 'pg'
import { DatabaseFailure, describeFailure, PoolBusyError } from './errors'
import { maxFacetWorkMemMb, minFacetWorkMemMb } from './filters'
import { assertReadOnlyStatement, type Statement } from './statements'

export const defaultStatementTimeoutMs = 10_000
export const connectTimeoutMs = 10_000

export type SessionOptions = {
  statementTimeoutMs?: number
  poolSize?: number
  workMemMb?: number
}

type Background = { error: Error | null }

export class ReadOnlySession {
  readonly #client: pg.Client
  readonly #background: Background

  constructor(client: pg.Client, background: Background) {
    this.#client = client
    this.#background = background
  }

  async rows<T extends pg.QueryResultRow>(
    statement: Statement,
    values: readonly unknown[] = [],
  ): Promise<T[]> {
    assertReadOnlyStatement(statement.text)
    this.#failIfConnectionBroke()
    if (!statement.orderedScan) {
      const result = await this.#client.query<T>(statement.text, [...values])
      this.#failIfConnectionBroke()
      return result.rows
    }
    // The planner estimates a name, version or executor at a few thousand rows however common it is, and then reads all of that value's rows with a bitmap scan and sorts them. An ordered scan of the recipe index stops after the limit, so a statement that drives one scan per value is planned without bitmap scans.
    await this.#client.query('SET LOCAL enable_bitmapscan = off')
    const result = await this.#client.query<T>(statement.text, [...values])
    this.#failIfConnectionBroke()
    await this.#client.query('SET LOCAL enable_bitmapscan = on')
    return result.rows
  }

  #failIfConnectionBroke(): void {
    if (this.#background.error !== null) {
      throw this.#background.error
    }
  }
}

// Nitro bundles the startup plugin and the routes as separate chunks, each with its own copy of this module, so the registry is shared through globalThis for the shutdown hook to reach the pools the routes opened.
const poolsKey = Symbol.for('dbos-ui.read-pools')
const shared = globalThis as typeof globalThis & { [poolsKey]?: Map<string, pg.Pool> }
shared[poolsKey] ??= new Map<string, pg.Pool>()
const pools: Map<string, pg.Pool> = shared[poolsKey]
const idleTimeoutMs = 30_000

function poolFor(url: string, size: number): pg.Pool {
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error('the pool size must be a positive whole number')
  }
  const key = `${size}:${url}`
  const existing = pools.get(key)
  if (existing !== undefined) {
    return existing
  }
  const pool = new pg.Pool({
    connectionString: url,
    max: size,
    connectionTimeoutMillis: connectTimeoutMs,
    idleTimeoutMillis: idleTimeoutMs,
    allowExitOnIdle: true,
  })
  pool.on('error', (error) => {
    console.error('a pooled DBOS read connection failed while idle', describeFailure(error))
  })
  pools.set(key, pool)
  return pool
}

export async function closeReadPoolsFor(url: string): Promise<void> {
  const closing = [...pools].filter(([key]) => key.slice(key.indexOf(':') + 1) === url)
  for (const [key] of closing) {
    pools.delete(key)
  }
  await Promise.all(closing.map(([, pool]) => pool.end()))
}

export async function closeReadPools(): Promise<void> {
  const open = [...pools.values()]
  pools.clear()
  await Promise.all(open.map((pool) => pool.end()))
}

async function acquire(pool: pg.Pool, size: number): Promise<pg.PoolClient> {
  try {
    return await pool.connect()
  } catch (error) {
    if (pool.totalCount >= size && pool.idleCount === 0) {
      throw new PoolBusyError(size)
    }
    throw error
  }
}

export async function withReadOnlySession<T>(
  url: string,
  work: (session: ReadOnlySession) => Promise<T>,
  options: SessionOptions = {},
): Promise<T> {
  const timeoutMs = options.statementTimeoutMs ?? defaultStatementTimeoutMs
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('the statement timeout must be a positive whole number of milliseconds')
  }
  const megabytes = options.workMemMb
  if (
    megabytes !== undefined &&
    (!Number.isInteger(megabytes) || megabytes < minFacetWorkMemMb || megabytes > maxFacetWorkMemMb)
  ) {
    throw new Error(
      `work_mem must be a whole number of megabytes between ${minFacetWorkMemMb} and ${maxFacetWorkMemMb}`,
    )
  }
  const background: Background = { error: null }
  const pool = options.poolSize === undefined ? undefined : poolFor(url, options.poolSize)
  const pooled = pool === undefined ? undefined : await acquire(pool, options.poolSize ?? 0)
  const client =
    pooled ?? new pg.Client({ connectionString: url, connectionTimeoutMillis: connectTimeoutMs })
  const onError = (error: Error) => {
    background.error = error
  }
  client.on('error', onError)
  let broken = true
  try {
    if (pooled === undefined) {
      await client.connect()
    }
    await client.query('BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ')
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`)
    if (megabytes !== undefined) {
      await client.query(`SET LOCAL work_mem = '${megabytes}MB'`)
    }
    const state = await client.query<{ read_only: string }>(
      "SELECT current_setting('transaction_read_only') AS read_only",
    )
    if (state.rows[0]?.read_only !== 'on') {
      throw new DatabaseFailure('the connection did not enter a read-only transaction')
    }
    const result = await work(new ReadOnlySession(client, background))
    if (background.error !== null) {
      throw background.error
    }
    await client.query('ROLLBACK')
    broken = false
    return result
  } finally {
    if (pooled === undefined) {
      await client.query('ROLLBACK').catch((error: unknown) => {
        console.error('a DBOS read session could not roll back', describeFailure(error))
      })
      await client.end().catch((error: unknown) => {
        console.error('a DBOS read connection could not be closed', describeFailure(error))
      })
    } else {
      client.removeListener('error', onError)
      pooled.release(broken)
    }
  }
}

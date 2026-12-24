import { writeSync } from 'node:fs'
import pg from 'pg'
import { QueryTimeoutError } from '../../src/server/dbos/errors'
import type { Ctx, Shape } from './shapes'
import { hasTwoOver, summarize } from './stats'
import {
  limitMs,
  minimumSamples,
  type Outcome,
  type Phase,
  planThresholdMs,
  warmupRuns,
} from './verdict'

export function progress(message: string): void {
  writeSync(2, `${new Date().toISOString()} ${message}\n`)
}

export type SessionState = { workMem: string | null; noBitmapScan: boolean }

export type Captured = {
  text: string
  values: unknown[]
  workMem: string | null
  noBitmapScan: boolean
}

export function noteSetting(state: SessionState, text: string): void {
  const memory = /^SET LOCAL work_mem = '(\d+MB)'$/.exec(text)
  if (memory !== null) {
    state.workMem = memory[1] as string
  }
  if (text === 'SET LOCAL enable_bitmapscan = off') {
    state.noBitmapScan = true
  }
  if (text === 'SET LOCAL enable_bitmapscan = on' || /^BEGIN/i.test(text)) {
    state.noBitmapScan = false
  }
  if (/^BEGIN/i.test(text)) {
    state.workMem = null
  }
}

export function replaySettings(statement: Captured, timeoutMs: number): string[] {
  return [
    `SET LOCAL statement_timeout = ${timeoutMs}`,
    ...(statement.workMem === null ? [] : [`SET LOCAL work_mem = '${statement.workMem}'`]),
    ...(statement.noBitmapScan ? ['SET LOCAL enable_bitmapscan = off'] : []),
  ]
}

async function captureStatements(work: () => Promise<unknown>): Promise<Captured[]> {
  const captured: Captured[] = []
  const state: SessionState = { workMem: null, noBitmapScan: false }
  const prototype = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }
  const original = prototype.query
  prototype.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0]
    const text = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text
    if (typeof text === 'string') {
      noteSetting(state, text)
    }
    if (
      typeof text === 'string' &&
      /^\s*select\s/i.test(text) &&
      !text.includes("current_setting('transaction_read_only')") &&
      !text.includes('dbos_migrations')
    ) {
      const values = Array.isArray(args[1])
        ? args[1]
        : ((first as { values?: unknown[] }).values ?? [])
      captured.push({ text, values, workMem: state.workMem, noBitmapScan: state.noBitmapScan })
    }
    return original.apply(this, args)
  }
  try {
    await work()
  } catch (error) {
    if (!(error instanceof QueryTimeoutError)) {
      throw error
    }
  } finally {
    prototype.query = original
  }
  return captured
}

const explainLimitMs = 30_000

async function plan(client: pg.Client, prefix: string, statement: Captured): Promise<string> {
  await client.query('BEGIN READ ONLY')
  try {
    for (const setting of replaySettings(statement, explainLimitMs)) {
      await client.query(setting)
    }
    const result = await client.query<Record<string, string>>({
      text: `${prefix} ${statement.text}`,
      values: statement.values,
    })
    return result.rows.map((row) => row['QUERY PLAN']).join('\n')
  } finally {
    await client.query('ROLLBACK')
  }
}

async function explain(url: string, statements: readonly Captured[]): Promise<string[]> {
  const plans: string[] = []
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    for (const statement of statements) {
      let text: string
      try {
        text = await plan(client, 'EXPLAIN (ANALYZE, BUFFERS)', statement)
      } catch (error) {
        if ((error as { code?: string }).code !== '57014') {
          throw error
        }
        text = `EXPLAIN ANALYZE ran past ${explainLimitMs} ms; this is the plan without execution\n${await plan(client, 'EXPLAIN', statement)}`
      }
      plans.push(
        text.length > 20_000 ? `${text.slice(0, 20_000)}\n[plan cut at 20000 characters]` : text,
      )
    }
  } finally {
    await client.end()
  }
  return plans
}

export async function measureShape(shape: Shape, phase: Phase, ctx: Ctx): Promise<Outcome> {
  const outcome: Outcome = {
    key: `${shape.id}@${phase}`,
    id: shape.id,
    phase,
    area: shape.area,
    state: 'measured',
    samples: 0,
    p50Ms: null,
    p95Ms: null,
    maxMs: null,
    stoppedEarly: null,
    error: null,
    plans: [],
  }
  const samples: number[] = []
  for (let run = 0; run < warmupRuns + minimumSamples; run += 1) {
    const began = performance.now()
    try {
      await shape.run(ctx, run)
    } catch (error) {
      if (error instanceof QueryTimeoutError) {
        outcome.state = 'timeout'
      } else {
        outcome.state = 'error'
        outcome.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      }
      break
    }
    const elapsed = performance.now() - began
    if (run < warmupRuns) {
      continue
    }
    samples.push(elapsed)
    if (hasTwoOver(samples, limitMs)) {
      outcome.stoppedEarly = `two samples over ${limitMs} ms after ${samples.length} runs`
      break
    }
  }
  if (samples.length > 0) {
    const summary = summarize(samples)
    outcome.samples = summary.count
    outcome.p50Ms = summary.p50
    outcome.p95Ms = summary.p95
    outcome.maxMs = summary.max
  }
  const slow = (outcome.p95Ms ?? 0) >= planThresholdMs || outcome.state === 'timeout'
  if (slow && outcome.state !== 'error') {
    try {
      const statements = await captureStatements(() => shape.run(ctx, 0))
      outcome.plans = await explain(ctx.url, statements)
    } catch (error) {
      outcome.state = 'error'
      outcome.error = `the plan could not be captured: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  if (shape.diagnose !== undefined && outcome.state !== 'error') {
    try {
      const lines = await shape.diagnose(ctx)
      const first = await explain(ctx.url, await captureStatements(() => shape.run(ctx, 0)))
      const repeat = await explain(ctx.url, await captureStatements(() => shape.run(ctx, 0)))
      outcome.plans.push(
        ...lines.map((line) => `DIAGNOSTIC: ${line}`),
        ...first.map(
          (plan, index) =>
            `EXPLAIN statement ${index + 1}, first capture (cache state as the sweep left it; a cold cache would need a Postgres restart):\n${plan}`,
        ),
        ...repeat.map(
          (plan, index) => `EXPLAIN statement ${index + 1}, repeat capture (warm):\n${plan}`,
        ),
      )
    } catch (error) {
      outcome.state = 'error'
      outcome.error = `the diagnostics could not be captured: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  return outcome
}

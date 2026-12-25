import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { expect, it } from 'vitest'
import { recognizeCatalog } from '../../src/server/dbos/indexRecipes'
import { closeReadPools } from '../../src/server/dbos/session'
import { indexCoverage } from '../../src/server/indexes/coverage'
import { collectFacts, type LoadRecord } from './facts'
import { hardwareRecord, postgresRecord } from './hardware'
import { databaseUrl } from './schema'
import { appConfig, assertWindowsAreFull, registry, selectShapes, shapeKeys } from './shapes'
import { measureShape, progress } from './sweep'
import type { TimelineFile } from './timeline'
import {
  limitMs,
  minimumSamples,
  type Outcome,
  type Phase,
  type RecipeRecord,
  type RunResults,
  warmupRuns,
} from './verdict'

const root = join(import.meta.dirname, '..', '..')

function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set`)
  }
  return value
}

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

async function withAdmin<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

it(
  'measures every reachable query shape against the generated database',
  async () => {
    const adminUrl = required('ACCEPT_ADMIN_URL')
    const database = required('ACCEPT_DB')
    const resultsFile = required('ACCEPT_RESULTS')
    const dataDirectory = required('ACCEPT_DATA_DIR')
    const filter =
      process.env.ACCEPT_FILTER === undefined || process.env.ACCEPT_FILTER === ''
        ? null
        : process.env.ACCEPT_FILTER
    const load = JSON.parse(readFileSync(required('ACCEPT_LOAD_FILE'), 'utf8')) as LoadRecord
    const adminDatabaseUrl = databaseUrl(adminUrl, database)

    const chosen = selectShapes(filter)
    const phaseName = required('ACCEPT_PHASE')
    if (phaseName !== 'sdk' && phaseName !== 'recipes' && phaseName !== 'both') {
      throw new Error('ACCEPT_PHASE must be sdk, recipes or both')
    }
    const wanted: Phase[] = phaseName === 'both' ? ['sdk', 'recipes'] : [phaseName]
    const expected = shapeKeys(chosen).filter((key) =>
      wanted.some((phase) => key.endsWith(`@${phase}`)),
    )
    const postgres = await postgresRecord(adminDatabaseUrl)
    const results: RunResults = {
      meta: {
        rows: load.rows,
        thin: load.thin,
        schemaVersion: load.schemaVersion,
        postgres: postgres.version,
        node: process.version,
        limitMs,
        minimumSamples,
        warmupRuns,
        startedAt: new Date().toISOString(),
        finishedAt: '',
        filter,
        statementTimeoutMs: appConfig.statementTimeoutSeconds * 1000,
        poolSize: appConfig.poolSize,
        sweepStopped: null,
        phase: phaseName,
      },
      hardware: await hardwareRecord(dataDirectory),
      settings: postgres.settings,
      recipes: [],
      expected,
      outcomes: [],
      timeline: (JSON.parse(readFileSync(required('ACCEPT_TIMELINE_FILE'), 'utf8')) as TimelineFile)
        .entries,
    }
    const budgetMinutes = Number(required('ACCEPT_SWEEP_MINUTES'))
    if (!Number.isFinite(budgetMinutes) || budgetMinutes <= 0) {
      throw new Error('ACCEPT_SWEEP_MINUTES must be a positive number')
    }
    const deadline = Date.now() + budgetMinutes * 60_000
    const save = () => writeFileSync(resultsFile, `${JSON.stringify(results)}\n`)
    save()

    const facts = await collectFacts(adminDatabaseUrl, load)
    progress(
      `facts collected: ${registry.length} shapes registered, ${chosen.length} chosen; data clock now_ms=${facts.nowMs}, wall clock ${Date.now()}, the sweep runs ${Math.round((Date.now() - facts.nowMs) / 60000)} minutes after the data's clock`,
    )

    const roBlock = sqlBlocks(readFileSync(join(root, 'docs', 'database-roles.md'), 'utf8'))[0]
    if (roBlock === undefined) {
      throw new Error('docs/database-roles.md holds no read-only role block')
    }
    const password = `acc-${randomBytes(12).toString('hex')}`
    await withAdmin(adminDatabaseUrl, async (client) => {
      for (const statement of statements(roBlock)) {
        await client.query(statement.replaceAll('<secret>', password))
      }
    })
    const roUrl = new URL(adminDatabaseUrl)
    roUrl.username = 'pharos_ro'
    roUrl.password = password
    const ctx = {
      url: roUrl.toString(),
      settings: {
        statementTimeoutMs: appConfig.statementTimeoutSeconds * 1000,
        poolSize: appConfig.poolSize,
      },
      facts,
    }
    await assertWindowsAreFull(ctx)

    const runPhase = async (phase: Phase) => {
      const shapes = chosen.filter((shape) => shape.phases.includes(phase))
      const began = Date.now()
      let index = 0
      for (const shape of shapes) {
        if (Date.now() > deadline) {
          results.meta.sweepStopped = `the ${budgetMinutes} minute budget ended during the ${phase} phase, before ${shape.id}`
          break
        }
        index += 1
        const outcome: Outcome = await measureShape(shape, phase, { ...ctx, phase })
        results.outcomes.push(outcome)
        save()
        progress(
          `${phase} ${index}/${shapes.length} ${outcome.key}: ${outcome.state} p95=${outcome.p95Ms?.toFixed(1) ?? '-'} ms`,
        )
      }
      results.timeline.push({
        phase: `sweep ${phase} phase (${index} of ${shapes.length} shapes)`,
        seconds: (Date.now() - began) / 1000,
      })
      save()
    }

    const before = recognizeCatalog([])
    const sdk = await indexCoverage.refresh(ctx.url, ctx.settings)
    expect(sdk.coverage, 'the generated SDK schema already carries recipe indexes').toEqual(
      before.coverage,
    )
    expect(sdk.prefix).toEqual(before.prefix)
    expect(sdk.trigram).toBe(before.trigram)
    if (wanted.includes('sdk')) {
      await runPhase('sdk')
    }

    if (
      wanted.includes('recipes') &&
      results.meta.sweepStopped === null &&
      chosen.some((shape) => shape.phases.includes('recipes'))
    ) {
      const blocks = sqlBlocks(readFileSync(join(root, 'docs', 'index-recipes.md'), 'utf8'))
      const [filterBlock, prefixBlock, extensionBlock, trigramBlock] = blocks
      if (
        filterBlock === undefined ||
        prefixBlock === undefined ||
        extensionBlock === undefined ||
        trigramBlock === undefined
      ) {
        throw new Error('docs/index-recipes.md does not hold the four recipe blocks')
      }
      const recipes: RecipeRecord[] = []
      await withAdmin(adminDatabaseUrl, async (client) => {
        await client.query("SET maintenance_work_mem = '768MB'")
        await client.query('SET max_parallel_maintenance_workers = 2')
        await client.query(extensionBlock)
        for (const statement of [filterBlock, prefixBlock, trigramBlock].flatMap(statements)) {
          const name = /INDEX CONCURRENTLY (\w+)/.exec(statement)?.[1]
          if (name === undefined) {
            throw new Error(`a recipe statement names no index: ${statement}`)
          }
          const began = performance.now()
          await client.query(statement)
          const buildSeconds = (performance.now() - began) / 1000
          const size = await client.query<{ bytes: string }>(
            'SELECT pg_relation_size($1::regclass)::text AS bytes',
            [`dbos.${name}`],
          )
          recipes.push({
            name,
            ddl: statement,
            buildSeconds,
            sizeBytes: Number(size.rows[0]?.bytes),
          })
          progress(`recipe ${name}: ${buildSeconds.toFixed(1)} s`)
        }
        await client.query('VACUUM (ANALYZE) dbos.workflow_status')
      })
      results.recipes = recipes
      results.timeline.push({
        phase: 'index recipes built and vacuumed',
        seconds: recipes.reduce((sum, recipe) => sum + recipe.buildSeconds, 0),
      })
      save()
      const after = await indexCoverage.refresh(ctx.url, ctx.settings)
      expect(after.coverage, 'the app did not recognize the documented recipes').toEqual({
        name: 'full',
        applicationVersion: 'full',
        executor: 'full',
        user: 'set-values',
      })
      expect(after.prefix, 'the app did not recognize the two prefix indexes').toEqual({
        name: true,
        id: true,
      })
      expect(after.trigram, 'the app did not recognize the trigram index').toBe(true)
      await runPhase('recipes')
    }

    results.meta.finishedAt = new Date().toISOString()
    save()
    await closeReadPools()
  },
  8 * 3_600_000,
)

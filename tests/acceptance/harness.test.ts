import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { filterFields } from '../../src/server/dbos/filters'
import { searchModes, sortDirections, sortFields } from '../../src/server/dbos/listOrder'
import { rangePresets } from '../../src/server/dbos/range'
import { supportedPostgresMajors, supportedSchemaVersions } from '../../src/server/dbos/window'
import { panels } from '../../src/server/overview/endpoints'
import { exportedReads } from '../store/read-contract-context'
import { readFeatures } from '../store/read-contract-features'
import { featureSweep, notSwept } from './coverage'
import type { Facts } from './facts'
import { chunkStatements } from './generator-sql'
import { buildSettingsFor, classifyPostData, firstWave, runPool, weightOf } from './postdata'
import { allKeys, appConfig, type Ctx, registry, selectShapes, shapeKeys } from './shapes'
import { hasTwoOver, percentile, summarize } from './stats'
import { noteSetting, replaySettings, type SessionState } from './sweep'
import { e2eSpec, unreachable } from './unreachable'
import {
  judgeRun,
  judgeShape,
  limitMs,
  minimumSamples,
  type Outcome,
  planThresholdMs,
  type RunResults,
  renderDataStepFailure,
  renderMarkdown,
  warmupRuns,
} from './verdict'

const root = join(import.meta.dirname, '..', '..')
const script = readFileSync(join(root, 'scripts', 'run-acceptance.sh'), 'utf8')

describe('percentile and summary', () => {
  it('uses the nearest rank', () => {
    const samples = Array.from({ length: 30 }, (_, index) => index + 1)
    expect(percentile(samples, 0.95)).toBe(29)
    expect(percentile(samples, 0.5)).toBe(15)
    expect(percentile([5], 0.95)).toBe(5)
    expect(percentile([9, 1, 5], 1)).toBe(9)
  })

  it('does not depend on the order of the samples', () => {
    expect(
      percentile([30, 1, 20, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19], 0.95),
    ).toBe(20)
  })

  it('refuses no samples and a bad fraction', () => {
    expect(() => percentile([], 0.95)).toThrow(RangeError)
    expect(() => percentile([1], 0)).toThrow(RangeError)
    expect(() => percentile([1], 1.5)).toThrow(RangeError)
  })

  it('summarizes count, median, p95 and max', () => {
    expect(summarize([10, 20, 30, 40])).toEqual({ count: 4, p50: 20, p95: 40, max: 40 })
  })

  it('finds two samples over the limit', () => {
    expect(hasTwoOver([1, 2000, 3], limitMs)).toBe(false)
    expect(hasTwoOver([1, 2000, 1001], limitMs)).toBe(true)
    expect(hasTwoOver([1000, 1000], limitMs)).toBe(true)
    expect(hasTwoOver([999, 1000], limitMs)).toBe(false)
  })

  it('a p95 of 30 samples exceeds the limit exactly when two samples do', () => {
    const one = [...Array.from({ length: 29 }, () => 10), 5000]
    const two = [...Array.from({ length: 28 }, () => 10), 5000, 5000]
    expect(percentile(one, 0.95)).toBeLessThan(limitMs)
    expect(percentile(two, 0.95)).toBeGreaterThan(limitMs)
    expect(minimumSamples).toBe(30)
  })
})

function outcome(change: Partial<Outcome> = {}): Outcome {
  return {
    key: 'a@sdk',
    id: 'a',
    phase: 'sdk',
    area: 'list',
    state: 'measured',
    samples: minimumSamples,
    p50Ms: 1,
    p95Ms: 2,
    maxMs: 3,
    stoppedEarly: null,
    error: null,
    plans: [],
    ...change,
  }
}

function results(outcomes: Outcome[], expected: string[], rows = 10_000_000): RunResults {
  return {
    meta: {
      rows,
      thin: 1,
      schemaVersion: supportedSchemaVersions.max,
      postgres: 'PostgreSQL test',
      node: 'v0',
      limitMs,
      minimumSamples,
      warmupRuns,
      startedAt: 'a',
      finishedAt: 'b',
      filter: null,
      statementTimeoutMs: 10_000,
      poolSize: 5,
      sweepStopped: null,
      phase: 'both',
    },
    hardware: { CPUs: '4' },
    settings: { shared_buffers: '1536 MB' },
    recipes: [],
    expected,
    outcomes,
    timeline: [{ phase: 'load', seconds: 1800 }],
  }
}

describe('the verdict', () => {
  it('passes a measured shape with a p95 under the limit', () => {
    expect(judgeShape(outcome()).pass).toBe(true)
  })

  it('fails a shape at or over the limit, a timeout, an error and too few samples', () => {
    expect(judgeShape(outcome({ p95Ms: limitMs })).pass).toBe(false)
    expect(judgeShape(outcome({ p95Ms: limitMs + 1 })).pass).toBe(false)
    expect(judgeShape(outcome({ state: 'timeout' })).pass).toBe(false)
    expect(judgeShape(outcome({ state: 'error', error: 'boom' })).reason).toContain('boom')
    expect(judgeShape(outcome({ samples: minimumSamples - 1 })).pass).toBe(false)
    expect(judgeShape(outcome({ samples: 0, p95Ms: null })).pass).toBe(false)
  })

  it('fails a shape that stopped early yet claims a p95 under the limit', () => {
    expect(judgeShape(outcome({ stoppedEarly: 'two samples over' })).pass).toBe(false)
  })

  const keys = ['a@sdk']
  const gate = (
    rows = 10_000_000,
    canonicalKeys: readonly string[] | null = keys,
    phase: 'sdk' | 'recipes' | 'both' = 'both',
  ) => ({ mode: 'gate', rows, canonicalKeys, phase }) as const
  const custom = { mode: 'custom', rows: null, canonicalKeys: null, phase: null } as const

  it('passes a run only when every expected shape is judged and passes', () => {
    expect(judgeRun(results([outcome()], keys), gate()).pass).toBe(true)
    const slow = results([outcome({ p95Ms: 5000 })], keys)
    expect(judgeRun(slow, gate())).toMatchObject({ pass: false, failed: 1 })
  })

  it('fails a run that never judged an expected shape', () => {
    const both = ['a@sdk', 'b@sdk']
    const judged = judgeRun(results([outcome()], both), gate(10_000_000, both))
    expect(judged.pass).toBe(false)
    expect(judged.missing).toEqual(['b@sdk'])
    expect(judged.failed).toBe(1)
  })

  it('fails a run with a shape it did not expect, a shape twice, or nothing expected', () => {
    expect(
      judgeRun(results([outcome(), outcome({ key: 'x@sdk', id: 'x' })], keys), gate()).unexpected,
    ).toEqual(['x@sdk'])
    expect(judgeRun(results([outcome(), outcome()], keys), gate()).duplicates).toEqual(['a@sdk'])
    expect(judgeRun(results([], []), gate(10_000_000, [])).pass).toBe(false)
  })

  it('never lets a smaller, filtered or shortened run pass as the gate', () => {
    const smoke = judgeRun(results([outcome()], keys, 1_000_000), gate())
    expect(smoke.pass).toBe(false)
    expect(smoke.policyFailures.join(' ')).toContain('1000000 rows')
    const filtered = results([outcome()], keys)
    filtered.meta.filter = '^overview/'
    expect(judgeRun(filtered, gate()).policyFailures.join(' ')).toContain('filtered')
    const fewer = results([outcome()], keys)
    expect(judgeRun(fewer, gate(10_000_000, ['a@sdk', 'b@sdk'])).pass).toBe(false)
    expect(judgeRun(fewer, gate(10_000_000, null)).pass).toBe(false)
  })

  it('judges a custom run on what it measured and labels it', () => {
    const smoke = results([outcome()], keys, 1_000_000)
    const judged = judgeRun(smoke, custom)
    expect(judged.pass).toBe(true)
    expect(renderMarkdown(smoke, judged, 'custom')).toContain('NOT A GATING RUN')
    expect(renderMarkdown(smoke, judged, 'informational')).toContain('lower bound')
  })

  it('judges each phase job against its own shapes and fails a run that measured the other phase', () => {
    const sdkOnly = results([outcome()], ['a@sdk'])
    sdkOnly.meta.phase = 'sdk'
    expect(judgeRun(sdkOnly, gate(10_000_000, ['a@sdk'], 'sdk')).pass).toBe(true)
    const wrong = judgeRun(sdkOnly, gate(10_000_000, ['a@sdk'], 'recipes'))
    expect(wrong.pass).toBe(false)
    expect(wrong.policyFailures.join(' ')).toContain('not the recipes phase')
    const both = results([outcome()], ['a@sdk'])
    expect(judgeRun(both, gate(10_000_000, ['a@sdk'], 'sdk')).pass).toBe(false)
  })

  it('refuses to judge an errored shape that recorded no error', () => {
    expect(() => judgeShape(outcome({ state: 'error', error: null }))).toThrow(/without recording/)
  })

  it('writes the headline, the failing shapes and the plans into the markdown', () => {
    const run = results(
      [
        outcome({ key: 'a@sdk', p95Ms: 900, plans: ['Seq Scan on workflow_status'] }),
        outcome({ key: 'b@sdk', id: 'b', p95Ms: 3000 }),
      ],
      ['a@sdk', 'b@sdk'],
    )
    const text = renderMarkdown(
      run,
      judgeRun(run, {
        mode: 'gate',
        rows: 10_000_000,
        canonicalKeys: ['a@sdk', 'b@sdk'],
        phase: 'both',
      }),
    )
    expect(text).toContain('FAIL')
    expect(text).toContain('1 of 2 shapes pass')
    expect(text).toContain('b@sdk')
    expect(text).toContain('Seq Scan on workflow_status')
    expect(planThresholdMs).toBe(limitMs * 0.8)
  })
})

describe('the shape registry', () => {
  const covered = new Set(registry.flatMap((shape) => [...shape.covers]))
  const reads = exportedReads()

  it('names every shape once and keys every phase', () => {
    const ids = registry.map((shape) => shape.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(allKeys()).toEqual(shapeKeys(registry))
    expect(registry.length).toBeGreaterThan(300)
    for (const shape of registry) {
      expect(shape.phases.length, shape.id).toBeGreaterThan(0)
    }
  })

  it('puts every shape in exactly one phase job, and the phase jobs together hold every key', () => {
    const keysOf = allKeys()
    const sdk = keysOf.filter((key) => key.endsWith('@sdk'))
    const recipes = keysOf.filter((key) => key.endsWith('@recipes'))
    expect(sdk.length + recipes.length).toBe(keysOf.length)
    expect(new Set([...sdk, ...recipes]).size).toBe(keysOf.length)
    const pinned = JSON.parse(
      readFileSync(join(import.meta.dirname, 'expected-keys.json'), 'utf8'),
    ) as string[]
    expect(pinned.filter((key) => key.endsWith('@sdk'))).toEqual(sdk)
    expect(pinned.filter((key) => key.endsWith('@recipes'))).toEqual(recipes)
    for (const shape of registry) {
      for (const phase of shape.phases) {
        expect(keysOf, `${shape.id}@${phase}`).toContain(`${shape.id}@${phase}`)
      }
    }
    expect(recipes.length).toBeGreaterThan(300)
  })

  it('sweeps every function the read module exports, or lists it with a reason', () => {
    const missing = reads.filter((name) => !covered.has(name) && notSwept[name] === undefined)
    expect(
      missing,
      'src/server/dbos/read.ts exports a read that no acceptance shape calls: add shapes to tests/acceptance/shapes.ts',
    ).toEqual([])
    for (const reason of Object.values(notSwept)) {
      expect(reason.length).toBeGreaterThan(10)
    }
    for (const name of covered) {
      expect(reads, `a shape names ${name}, which the read module does not export`).toContain(name)
    }
  })

  it('maps every read feature to shapes, an implicit proof or a named unreachable shape', () => {
    expect(Object.keys(featureSweep).sort()).toEqual([...readFeatures].sort())
    const unreachableIds = new Set(unreachable.map((item) => item.id))
    for (const [feature, how] of Object.entries(featureSweep)) {
      if (how.how === 'swept') {
        for (const name of how.reads) {
          expect(covered.has(name), `${feature} needs ${name}, which no shape calls`).toBe(true)
        }
      } else if (how.how === 'unreachable') {
        expect(unreachableIds.has(how.unreachable), `${feature} names ${how.unreachable}`).toBe(
          true,
        )
      } else {
        expect(how.reason.length, feature).toBeGreaterThan(10)
      }
    }
  })

  it('covers every time range preset, a custom range and every screen that takes a range', () => {
    for (const area of ['list', 'facets', 'overview'] as const) {
      const ranges = new Set(
        registry.filter((shape) => shape.area === area).map((shape) => shape.dims.range),
      )
      for (const preset of rangePresets) {
        expect(ranges.has(preset), `${area} has no ${preset} shape`).toBe(true)
      }
      expect(
        [...ranges].some((range) => range?.startsWith('c-')),
        `${area} has no custom range`,
      ).toBe(true)
    }
  })

  it('covers every filter field in the list and in the facets, in both index phases', () => {
    for (const field of filterFields) {
      const listShapes = registry.filter(
        (shape) => shape.dims.kind === 'filter' && shape.dims.filter === field,
      )
      expect(listShapes.length, `the list has no ${field} filter shape`).toBeGreaterThan(0)
      for (const shape of listShapes) {
        expect(shape.phases, shape.id).toEqual(['sdk', 'recipes'])
      }
      expect(
        registry.some((shape) => shape.area === 'facets' && shape.dims.filter === field),
        `the facets have no ${field} shape`,
      ).toBe(true)
    }
  })

  it('covers every sort field in both directions, inside the default cap and the largest cap (steps at its own 1,000 cap)', () => {
    for (const field of sortFields) {
      for (const direction of sortDirections) {
        for (const cap of field === 'steps' ? ['cap1k'] : ['cap10k', 'cap100k']) {
          expect(
            registry.some(
              (shape) => shape.dims.sort === `${field}:${direction}` && shape.dims.cap === cap,
            ),
            `${field} ${direction} ${cap}`,
          ).toBe(true)
        }
      }
    }
    expect(appConfig.sortCap).toBe(10_000)
  })

  it('covers prefix and contains search, an exact id, and a search combined with a filter or a sort', () => {
    for (const mode of searchModes) {
      expect(
        registry.some((shape) => shape.dims.search === mode && shape.dims.kind === 'search'),
      ).toBe(true)
    }
    expect(registry.some((shape) => shape.id.startsWith('list/search/id-exact/'))).toBe(true)
    expect(registry.some((shape) => shape.dims.kind === 'search-mix')).toBe(true)
  })

  it('covers every overview panel at its default range and at every preset it takes', () => {
    for (const panel of panels) {
      const own = registry.filter((shape) => shape.dims.panel === panel)
      expect(
        own.some((shape) => shape.dims.range === 'default'),
        panel,
      ).toBe(true)
      if (panel !== 'oldest-enqueued') {
        for (const preset of rangePresets) {
          expect(
            own.some((shape) => shape.dims.range === preset),
            `${panel} ${preset}`,
          ).toBe(true)
        }
      }
    }
    expect(registry.some((shape) => shape.id === 'screen/overview/default')).toBe(true)
  })

  it('filters by pattern and refuses a pattern that matches nothing', () => {
    expect(selectShapes('^overview/counts/').length).toBeGreaterThan(0)
    expect(() => selectShapes('^no such shape$')).toThrow(/matches no shape/)
    expect(selectShapes(null)).toBe(registry)
  })
})

describe('the shapes the interface cannot reach', () => {
  it('names each one once with a reason', () => {
    const ids = unreachable.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.length).toBeGreaterThanOrEqual(5)
    for (const item of unreachable) {
      expect(item.what.length, item.id).toBeGreaterThan(20)
      expect(item.why.length, item.id).toBeGreaterThan(20)
    }
  })

  it('names, for each one, the browser-side test that proves it or why no request reaches it', () => {
    const spec = readFileSync(join(root, e2eSpec), 'utf8')
    for (const item of unreachable) {
      if (item.e2e === null) {
        expect(
          (item.noRoute ?? '').length,
          `${item.id} has neither an e2e test nor a reason`,
        ).toBeGreaterThan(20)
      } else {
        expect(spec, `${item.id}: ${item.e2e}`).toContain(`test('${item.e2e}'`)
      }
    }
  })

  for (const item of unreachable) {
    it(`is refused or bounded at the server boundary: ${item.id}`, () => {
      expect(() => item.check()).not.toThrow()
    })
  }
})

describe('the post-data builder', () => {
  const dump = `
-- comment
SET statement_timeout = 0;
ALTER TABLE ONLY dbos.operation_outputs
    ADD CONSTRAINT operation_outputs_pkey PRIMARY KEY (workflow_uuid, function_id);
CREATE INDEX idx_one ON dbos.operation_outputs USING btree (completed_at_epoch_ms);
CREATE INDEX idx_status ON dbos.workflow_status USING btree (created_at);
CREATE TRIGGER t AFTER INSERT ON dbos.streams FOR EACH ROW EXECUTE FUNCTION dbos.f();
ALTER TABLE ONLY dbos.operation_outputs
    ADD CONSTRAINT fk FOREIGN KEY (workflow_uuid) REFERENCES dbos.workflow_status(workflow_uuid);
`
  it('classifies every statement, marks foreign keys not valid, and keeps what it does not know for last', () => {
    const items = classifyPostData(dump)
    expect(items.map((item) => item.kind)).toEqual([
      'constraint',
      'index',
      'index',
      'trigger',
      'fk',
    ])
    expect(items.map((item) => item.table)).toEqual([
      'operation_outputs',
      'operation_outputs',
      'workflow_status',
      'streams',
      'operation_outputs',
    ])
    expect(items[4]?.sql.endsWith('NOT VALID')).toBe(true)
    expect(classifyPostData("COMMENT ON INDEX dbos.i IS 'x';\n")[0]?.kind).toBe('other')
    expect(() => classifyPostData('-- nothing\n')).toThrow(/held no statement/)
  })

  it("builds a table's key before its indexes, foreign keys last, and the biggest table first", () => {
    const { ready, after, last } = firstWave(classifyPostData(dump))
    expect(ready.map((item) => item.label.slice(0, 20))).toContain('ALTER TABLE ONLY dbo')
    expect(ready.some((item) => item.kind === 'index' && item.table === 'operation_outputs')).toBe(
      false,
    )
    expect(after.get('operation_outputs')?.length).toBe(1)
    expect(last.length).toBe(1)
    expect(weightOf('operation_outputs')).toBeGreaterThan(weightOf('streams'))
    expect(buildSettingsFor('operation_outputs').workers).toBe(3)
  })

  it('runs at most N at once, releases work when its parent finishes, and stops on the first error', async () => {
    let active = 0
    let peak = 0
    const order: string[] = []
    await runPool(
      ['a', 'b', 'c', 'd'],
      2,
      (name) => (name === 'd' ? 9 : 1),
      async (name) => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push(name)
        active -= 1
        return name === 'a' ? ['a2'] : []
      },
    )
    expect(peak).toBe(2)
    expect(order).toContain('a2')
    expect(order.indexOf('a2')).toBeGreaterThan(order.indexOf('a'))
    await expect(
      runPool(
        ['x', 'y'],
        2,
        () => 1,
        async (name) => {
          if (name === 'y') {
            throw new Error('boom')
          }
          return []
        },
      ),
    ).rejects.toThrow('boom')
  })
})

describe('the timeline and a data step that did not finish', () => {
  it('says first that the data step did not finish and in which phase', () => {
    const text = renderDataStepFailure('post-data: keys and indexes', false, [
      { phase: 'load', seconds: 1801 },
    ])
    expect(text.split('\n')[0]).toBe('# DATA STEP DID NOT FINISH')
    expect(text).toContain('post-data: keys and indexes')
    expect(text).toContain('| load | 1801.0 |')
  })

  it('puts the timeline and a stopped sweep into the results', () => {
    const run = results([outcome()], ['a@sdk'])
    run.meta.sweepStopped = 'the 70 minute budget ended'
    const text = renderMarkdown(
      run,
      judgeRun(run, { mode: 'custom', rows: null, canonicalKeys: null, phase: null }),
      'custom',
    )
    expect(text).toContain('## Timeline')
    expect(text).toContain('| load | 1800.0 |')
    expect(text).toContain('SWEEP STOPPED EARLY')
  })
})

describe('the sweep runner', () => {
  it('gives every shape the phase it runs in, which the bound shapes need', () => {
    const source = readFileSync(join(import.meta.dirname, 'run.sweep.ts'), 'utf8')
    expect(source).toContain('measureShape(shape, phase, { ...ctx, phase })')
  })
})

describe('plan capture replays the session settings the app uses', () => {
  it('replays work_mem and the bitmap-scan switch of an ordered scan, and nothing for a plain statement', () => {
    const state: SessionState = { workMem: null, noBitmapScan: false }
    noteSetting(state, 'BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ')
    noteSetting(state, "SET LOCAL work_mem = '64MB'")
    noteSetting(state, 'SET LOCAL enable_bitmapscan = off')
    const ordered = { text: 'SELECT 1', values: [], ...state }
    expect(replaySettings(ordered, 30_000)).toEqual([
      'SET LOCAL statement_timeout = 30000',
      "SET LOCAL work_mem = '64MB'",
      'SET LOCAL enable_bitmapscan = off',
    ])
    noteSetting(state, 'SET LOCAL enable_bitmapscan = on')
    expect(state.noBitmapScan).toBe(false)
    noteSetting(state, 'BEGIN READ ONLY')
    const plain = { text: 'SELECT 1', values: [], ...state }
    expect(replaySettings(plain, 30_000)).toEqual(['SET LOCAL statement_timeout = 30000'])
  })
})

describe('the generator', () => {
  it('writes one statement per table for a chunk, thinning only the detail tables', () => {
    const full = chunkStatements(0, 1000, 1)
    const thin = chunkStatements(0, 1000, 5)
    expect(full.map((statement) => statement.table)).toEqual([
      'workflow_status',
      'workflow_input',
      'workflow_output',
      'operation_outputs',
      'notifications',
      'workflow_events',
      'streams',
    ])
    expect(full[0]?.sql).toContain('generate_series(0::bigint, 999::bigint, 1)')
    expect(thin[0]?.sql).toContain('generate_series(0::bigint, 999::bigint, 1)')
    expect(thin[1]?.sql).toContain('generate_series(0::bigint, 999::bigint, 5)')
    expect(chunkStatements(500_001, 1_000_000, 5)[1]?.sql).toContain(
      'generate_series(500005::bigint, 999999::bigint, 5)',
    )
  })
})

const sampleFacts: Facts = {
  rows: 10_000_000,
  thin: 1,
  nowMs: 1_800_000_000_000,
  oldestMs: 1_800_000_000_000 - 365 * 86_400_000,
  newestMs: 1_800_000_000_000 - 1000,
  commonNames: ['wf_000', 'wf_001', 'wf_002', 'wf_003', 'wf_004'],
  midNames: ['wf_100', 'wf_101', 'wf_102', 'wf_103', 'wf_104'],
  rareNames: ['rare_0', 'rare_1', 'rare_2', 'rare_3', 'rare_4'],
  missingName: 'no_such_workflow_name',
  currentVersions: ['v1', 'v2', 'v3'],
  oldVersions: ['o1', 'o2', 'o3'],
  currentExecutors: ['e1', 'e2', 'e3'],
  retiredExecutors: ['r1', 'r2', 'r3'],
  commonQueues: ['queue_0', 'queue_1', 'queue_2'],
  rareQueues: ['queue_11', 'queue_10'],
  users: ['user_1', 'user_37', 'user_123', 'user_250', 'user_499'],
  applications: ['orders', 'billing', 'notify'],
  recentIds: Array.from({ length: 40 }, (_, index) => `recent-${index}`),
  bulkIds: Array.from({ length: 10_000 }, (_, index) => `bulk-${index}`),
  oldIds: Array.from({ length: 40 }, (_, index) => `old-${index}`),
  newestId: 'newest',
  oldestId: 'oldest',
  cursors: ['deep-10k', 'deep-500k', 'deep-2m', 'deep-4m', 'deep-9m'].map((label) => ({
    label,
    createdAt: 1_790_000_000_000,
    id: `cursor-${label}`,
  })),
  childRoot: 'fx-child-0',
  childLeaf: 'fx-child-1554',
  forkRoot: 'fx-fork-0',
  forkLeaf: 'fx-fork-1364',
  forkMiddle: 'fx-fork-85',
  stepsBig: 'fx-steps-5000',
  steps100: 'fx-steps-100',
  steps5: 'fx-steps-5',
  payloadBig: 'fx-payload-1mb',
  communication: 'fx-comm',
  streamKeys: ['v-0', 'v-1', 'v-2'],
}

describe("the sweep's clock", () => {
  const minute = 60_000
  const day = 86_400_000
  const ranged = registry.filter(
    (shape) =>
      ['list', 'facets', 'screen', 'overview', 'executors', 'bulk'].includes(shape.area) &&
      shape.dims.kind !== 'bulk-targets' &&
      shape.dims.kind !== 'facets-privileges',
  )

  it('is the data clock: every window of every shape ends where the generated data ends', async () => {
    expect(ranged.length).toBeGreaterThan(250)
    for (const shape of ranged) {
      for (const k of [0, 1, 7, 31]) {
        const ctx: Ctx = {
          url: 'postgresql://unused',
          settings: { statementTimeoutMs: 10_000, poolSize: 5 },
          facts: sampleFacts,
          dry: true,
          windows: [],
          phase: shape.phases[0],
        }
        await shape.run(ctx, k)
        expect(ctx.windows?.length, `${shape.id} resolved no window`).toBeGreaterThan(0)
        const range = shape.dims.range ?? 'default'
        const ago = range === 'c-old-1h' ? 100 * day : range === 'c-old-7d' ? 200 * day : 0
        for (const window of ctx.windows ?? []) {
          expect(
            Math.abs(window.toMs - (sampleFacts.nowMs - ago)),
            `${shape.id} ends ${window.toMs - sampleFacts.nowMs} ms from the data's clock`,
          ).toBeLessThanOrEqual(5 * minute + 1)
          expect(window.fromMs, shape.id).toBeLessThan(window.toMs)
        }
      }
    }
  })

  it('bounds rows, never the range, in the phase that has no index, and lifts the bound with the recipes', async () => {
    const bound = registry.filter((shape) => shape.dims.kind === 'bound')
    expect(bound.length).toBe(21)
    for (const shape of bound) {
      for (const phase of shape.phases) {
        const ctx: Ctx = {
          url: 'postgresql://unused',
          settings: { statementTimeoutMs: 10_000, poolSize: 5 },
          facts: sampleFacts,
          dry: true,
          windows: [],
          phase,
        }
        await shape.run(ctx, 0)
      }
    }
    const wrong = registry.find((shape) => shape.id === 'list/bound/name/7d')
    const ctx: Ctx = {
      url: 'postgresql://unused',
      settings: { statementTimeoutMs: 10_000, poolSize: 5 },
      facts: sampleFacts,
      dry: true,
      windows: [],
      phase: 'sdk',
    }
    await expect(wrong?.run({ ...ctx, phase: undefined }, 0)).rejects.toThrow(/needs the phase/)
  })

  it('moves a custom range with the data clock and not with the wall clock', () => {
    const shape = registry.find((candidate) => candidate.id === 'list/default/c-6h')
    expect(shape).toBeDefined()
    const early = { ...sampleFacts, nowMs: 1_000_000_000_000 }
    const ctx: Ctx = {
      url: 'postgresql://unused',
      settings: { statementTimeoutMs: 10_000, poolSize: 5 },
      facts: early,
      dry: true,
      windows: [],
    }
    shape?.run(ctx, 0)
    expect(ctx.windows?.[0]?.toMs).toBeLessThanOrEqual(early.nowMs)
    expect(ctx.windows?.[0]?.toMs).toBeGreaterThan(early.nowMs - 5 * minute - 2)
  })
})

describe('the acceptance run', () => {
  it('pins the expected shapes in a committed list that the registry must equal', () => {
    const file = join(import.meta.dirname, 'expected-keys.json')
    if (process.env.UPDATE_ACCEPT_KEYS === '1') {
      writeFileSync(file, `${JSON.stringify(allKeys(), null, 2)}\n`)
    }
    expect(
      JSON.parse(readFileSync(file, 'utf8')),
      'the shape registry changed: run UPDATE_ACCEPT_KEYS=1 npx vitest run tests/acceptance/harness.test.ts and commit tests/acceptance/expected-keys.json',
    ).toEqual(allKeys())
  })

  it('has no fallback in the script', () => {
    expect(script).not.toMatch(/\|\| true/)
    expect(script).not.toMatch(/set \+e/)
    expect(script).toMatch(/^set -euo pipefail$/m)
  })

  it('sizes Postgres to the job container and refuses an unbounded one', () => {
    expect(script).toContain('shared_buffers = 1536MB')
    expect(script).toContain('dynamic_shared_memory_type = mmap')
    expect(script).toContain('cgroup memory.max is max')
    expect(script).toContain('cgroup cpu.max is max')
  })

  it('runs the app with the defaults the app ships', () => {
    expect(appConfig.statementTimeoutSeconds).toBe(10)
    expect(appConfig.poolSize).toBe(5)
    expect(limitMs).toBe(1_000)
  })
})

export const limitMs = 1_000
export const planThresholdMs = 800
export const minimumSamples = 30
export const warmupRuns = 3

export type Phase = 'sdk' | 'recipes'

export type Outcome = {
  key: string
  id: string
  phase: Phase
  area: string
  state: 'measured' | 'timeout' | 'error'
  samples: number
  p50Ms: number | null
  p95Ms: number | null
  maxMs: number | null
  stoppedEarly: string | null
  error: string | null
  plans: string[]
}

export type RecipeRecord = { name: string; ddl: string; buildSeconds: number; sizeBytes: number }

export type TimelineRow = { phase: string; seconds: number }

export type RunMeta = {
  rows: number
  thin: number
  schemaVersion: number
  postgres: string
  node: string
  limitMs: number
  minimumSamples: number
  warmupRuns: number
  startedAt: string
  finishedAt: string
  filter: string | null
  statementTimeoutMs: number
  poolSize: number
  sweepStopped: string | null
  phase: 'sdk' | 'recipes' | 'both'
}

export type RunResults = {
  meta: RunMeta
  hardware: Record<string, string>
  settings: Record<string, string>
  recipes: RecipeRecord[]
  expected: string[]
  outcomes: Outcome[]
  timeline: TimelineRow[]
}

export type ShapeJudgement = { pass: boolean; reason: string }

export function judgeShape(outcome: Outcome): ShapeJudgement {
  if (outcome.state === 'error') {
    if (outcome.error === null) {
      throw new Error(`${outcome.key} errored without recording the error`)
    }
    return { pass: false, reason: `errored: ${outcome.error}` }
  }
  if (outcome.state === 'timeout') {
    return { pass: false, reason: 'hit the statement timeout' }
  }
  if (outcome.p95Ms === null || outcome.samples < 1) {
    return { pass: false, reason: 'measured without a sample' }
  }
  if (outcome.p95Ms >= limitMs) {
    return { pass: false, reason: `p95 ${outcome.p95Ms.toFixed(1)} ms is not under ${limitMs} ms` }
  }
  if (outcome.stoppedEarly !== null) {
    return {
      pass: false,
      reason: `stopped early (${outcome.stoppedEarly}) with a p95 under the limit`,
    }
  }
  if (outcome.samples < minimumSamples) {
    return { pass: false, reason: `${outcome.samples} samples, fewer than ${minimumSamples}` }
  }
  return { pass: true, reason: 'p95 under the limit' }
}

export type Mode = 'gate' | 'informational' | 'custom'

export type Policy = {
  mode: Mode
  rows: number | null
  canonicalKeys: readonly string[] | null
  phase: 'sdk' | 'recipes' | 'both' | null
}

export type RunJudgement = {
  pass: boolean
  total: number
  passed: number
  failed: number
  failures: { key: string; reason: string }[]
  missing: string[]
  unexpected: string[]
  duplicates: string[]
  policyFailures: string[]
}

export function judgeRun(results: RunResults, policy: Policy): RunJudgement {
  const seen = new Map<string, Outcome>()
  const duplicates: string[] = []
  for (const outcome of results.outcomes) {
    if (seen.has(outcome.key)) {
      duplicates.push(outcome.key)
    }
    seen.set(outcome.key, outcome)
  }
  const expected = new Set(results.expected)
  const missing = results.expected.filter((key) => !seen.has(key))
  const unexpected = [...seen.keys()].filter((key) => !expected.has(key))
  const failures: { key: string; reason: string }[] = []
  let passed = 0
  for (const key of results.expected) {
    const outcome = seen.get(key)
    if (outcome === undefined) {
      continue
    }
    const judged = judgeShape(outcome)
    if (judged.pass) {
      passed += 1
    } else {
      failures.push({ key, reason: judged.reason })
    }
  }
  const policyFailures: string[] = []
  if (policy.mode !== 'custom') {
    if (results.meta.filter !== null) {
      policyFailures.push(`a run filtered to ${results.meta.filter} is not a ${policy.mode} run`)
    }
    if (policy.rows === null || results.meta.rows !== policy.rows) {
      policyFailures.push(
        `the run generated ${results.meta.rows} rows, not the ${policy.rows} this ${policy.mode} job requires`,
      )
    }
    if (policy.phase === null || results.meta.phase !== policy.phase) {
      policyFailures.push(
        `the run measured the ${results.meta.phase} phase, not the ${policy.phase} phase this ${policy.mode} job requires`,
      )
    }
    if (policy.canonicalKeys === null) {
      policyFailures.push('the registry gave no list of shapes to compare with')
    } else if (
      JSON.stringify([...results.expected].sort()) !==
      JSON.stringify([...policy.canonicalKeys].sort())
    ) {
      policyFailures.push(
        "the shapes the run expected are not the registry's shapes (tests/acceptance/expected-keys.json)",
      )
    }
  }
  const total = results.expected.length
  const pass =
    total > 0 &&
    failures.length === 0 &&
    missing.length === 0 &&
    unexpected.length === 0 &&
    duplicates.length === 0 &&
    policyFailures.length === 0
  return {
    pass,
    total,
    passed,
    failed: failures.length + missing.length,
    failures,
    missing,
    unexpected,
    duplicates,
    policyFailures,
  }
}

export function renderTimeline(rows: readonly TimelineRow[]): string[] {
  const lines = ['## Timeline', '', '| Phase | Seconds |', '| --- | --- |']
  for (const row of rows) {
    lines.push(`| ${row.phase.replaceAll('|', '/')} | ${row.seconds.toFixed(1)} |`)
  }
  lines.push('')
  return lines
}

export function renderDataStepFailure(
  current: string | null,
  finished: boolean,
  rows: readonly TimelineRow[],
): string {
  return [
    '# DATA STEP DID NOT FINISH',
    '',
    finished
      ? 'The data step finished but the sweep wrote no results.'
      : `The data step stopped during the phase: ${current ?? 'before the first phase'}. Nothing was measured, so nothing was judged.`,
    '',
    ...renderTimeline(rows),
  ].join('\n')
}

function cell(value: number | null): string {
  return value === null ? '-' : value.toFixed(1)
}

export function renderMarkdown(
  results: RunResults,
  judged: RunJudgement,
  mode: Mode = 'gate',
): string {
  const lines: string[] = []
  const verdict = judged.pass ? 'PASS' : 'FAIL'
  const headline =
    mode === 'gate'
      ? verdict
      : mode === 'informational'
        ? `INFORMATIONAL (${verdict}, not a gate)`
        : `NOT A GATING RUN (${verdict})`
  lines.push(
    `# Acceptance run at ${results.meta.rows.toLocaleString('en-US')} workflows: ${headline}`,
  )
  lines.push('')
  lines.push(
    `${judged.passed} of ${judged.total} shapes pass (warm p95 under ${results.meta.limitMs} ms, ${results.meta.minimumSamples} samples after ${results.meta.warmupRuns} warm-up runs, statement timeout ${results.meta.statementTimeoutMs} ms, pool ${results.meta.poolSize}).`,
  )
  if (results.meta.filter !== null) {
    lines.push('')
    lines.push(`PARTIAL RUN: only shapes matching \`${results.meta.filter}\` were measured.`)
  }
  if (results.meta.sweepStopped !== null) {
    lines.push('')
    lines.push(`SWEEP STOPPED EARLY: ${results.meta.sweepStopped}`)
  }
  for (const failure of judged.policyFailures) {
    lines.push('')
    lines.push(`FAILED: ${failure}`)
  }
  if (mode === 'informational') {
    lines.push('')
    lines.push(
      'A shape the sweep never reached (its step timed out) counts as failed, so this count is a lower bound.',
    )
  }
  if (judged.missing.length > 0) {
    lines.push('')
    lines.push(
      `FAILED: ${judged.missing.length} expected shapes were never judged: ${judged.missing.join(', ')}`,
    )
  }
  if (judged.unexpected.length > 0 || judged.duplicates.length > 0) {
    lines.push('')
    lines.push(
      `FAILED: results hold shapes that were not expected (${judged.unexpected.join(', ')}) or twice (${judged.duplicates.join(', ')})`,
    )
  }
  lines.push('')
  lines.push('## Where it ran')
  lines.push('')
  lines.push('| What | Value |')
  lines.push('| --- | --- |')
  lines.push(`| Postgres | ${results.meta.postgres} |`)
  lines.push(`| Node | ${results.meta.node} |`)
  lines.push(`| DBOS schema version | ${results.meta.schemaVersion} |`)
  lines.push(`| Detail-table thinning | every ${results.meta.thin} row(s) |`)
  for (const [name, value] of Object.entries(results.hardware)) {
    lines.push(`| ${name} | ${value.replaceAll('|', '/')} |`)
  }
  for (const [name, value] of Object.entries(results.settings)) {
    lines.push(`| postgres ${name} | ${value} |`)
  }
  lines.push('')
  if (results.recipes.length > 0) {
    lines.push('## Index recipes')
    lines.push('')
    lines.push('| Recipe | Build time (s) | Size (MB) |')
    lines.push('| --- | --- | --- |')
    for (const recipe of results.recipes) {
      lines.push(
        `| ${recipe.name} | ${recipe.buildSeconds.toFixed(1)} | ${(recipe.sizeBytes / 1_048_576).toFixed(0)} |`,
      )
    }
    lines.push('')
  }
  lines.push(...renderTimeline(results.timeline))
  lines.push('## Shapes that fail')
  lines.push('')
  if (judged.failures.length === 0) {
    lines.push('None.')
  } else {
    lines.push('| Shape | Reason |')
    lines.push('| --- | --- |')
    for (const failure of judged.failures) {
      lines.push(`| ${failure.key} | ${failure.reason} |`)
    }
  }
  lines.push('')
  lines.push('## Every shape, slowest first')
  lines.push('')
  lines.push('| Shape | Area | Samples | p50 (ms) | p95 (ms) | Max (ms) | Verdict |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  const ordered = [...results.outcomes].sort(
    (a, b) => (b.p95Ms ?? Infinity) - (a.p95Ms ?? Infinity),
  )
  for (const outcome of ordered) {
    const shape = judgeShape(outcome)
    lines.push(
      `| ${outcome.key} | ${outcome.area} | ${outcome.samples} | ${cell(outcome.p50Ms)} | ${cell(outcome.p95Ms)} | ${cell(outcome.maxMs)} | ${shape.pass ? 'pass' : 'FAIL'} |`,
    )
  }
  const planned = results.outcomes.filter((outcome) => outcome.plans.length > 0)
  if (planned.length > 0) {
    lines.push('')
    lines.push(
      `## Query plans of shapes at or above ${results.meta.limitMs * 0.8} ms, and the bulk diagnostics`,
    )
    for (const outcome of planned) {
      lines.push('')
      lines.push(`### ${outcome.key}`)
      for (const plan of outcome.plans) {
        lines.push('')
        lines.push('```')
        lines.push(plan)
        lines.push('```')
      }
    }
  }
  lines.push('')
  return lines.join('\n')
}

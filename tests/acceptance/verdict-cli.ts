import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { TimelineFile } from './timeline.ts'
import {
  judgeRun,
  type Mode,
  type RunResults,
  renderDataStepFailure,
  renderMarkdown,
} from './verdict.ts'

function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set`)
  }
  return value
}

const mode = required('ACCEPT_MODE')
if (mode !== 'gate' && mode !== 'informational' && mode !== 'custom') {
  throw new Error('ACCEPT_MODE must be gate, informational or custom')
}
const resultsFile = required('ACCEPT_RESULTS')
const markdownFile = required('ACCEPT_MARKDOWN')
const requiredRows = mode === 'custom' ? null : Number(required('ACCEPT_REQUIRED_ROWS'))
if (requiredRows !== null && (!Number.isInteger(requiredRows) || requiredRows < 1)) {
  throw new Error('ACCEPT_REQUIRED_ROWS must be a positive whole number')
}
const phase = required('ACCEPT_PHASE')
if (phase !== 'sdk' && phase !== 'recipes' && phase !== 'both') {
  throw new Error('ACCEPT_PHASE must be sdk, recipes or both')
}
const canonicalKeys =
  mode === 'custom'
    ? null
    : (JSON.parse(readFileSync(required('ACCEPT_KEYS_FILE'), 'utf8')) as string[]).filter(
        (key) => phase === 'both' || key.endsWith(`@${phase}`),
      )

if (!existsSync(resultsFile)) {
  const timelineFile = required('ACCEPT_TIMELINE_FILE')
  const timeline = existsSync(timelineFile)
    ? (JSON.parse(readFileSync(timelineFile, 'utf8')) as TimelineFile)
    : { entries: [], current: null, finished: false }
  const text = renderDataStepFailure(timeline.current, timeline.finished, timeline.entries)
  writeFileSync(markdownFile, `${text}\n`)
  const summaryFile = process.env.GITHUB_STEP_SUMMARY
  if (summaryFile !== undefined && summaryFile !== '') {
    appendFileSync(summaryFile, `${text}\n`)
  }
  console.error(text.split('\n').slice(0, 3).join(' '))
  process.exit(1)
}

const results = JSON.parse(readFileSync(resultsFile, 'utf8')) as RunResults
const judged = judgeRun(results, {
  mode: mode as Mode,
  rows: requiredRows,
  canonicalKeys,
  phase: mode === 'custom' ? null : phase,
})
const markdown = renderMarkdown(results, judged, mode as Mode)
writeFileSync(markdownFile, markdown)

const summary = process.env.GITHUB_STEP_SUMMARY
if (summary !== undefined && summary !== '') {
  appendFileSync(summary, `${markdown}\n`)
}

console.log(
  `${mode === 'gate' ? '' : `${mode.toUpperCase()} `}${judged.pass ? 'PASS' : 'FAIL'}: ${judged.passed} of ${judged.total} shapes pass at ${results.meta.rows} workflows`,
)
for (const failure of judged.failures) {
  console.log(`  ${failure.key}: ${failure.reason}`)
}
for (const key of judged.missing) {
  console.log(`  ${key}: never judged`)
}
for (const failure of judged.policyFailures) {
  console.log(`  ${failure}`)
}
process.exit(judged.pass ? 0 : 1)

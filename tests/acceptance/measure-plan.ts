import { percentile } from './stats.ts'

export const recipeIndexes: Record<string, string> = {
  name: 'CREATE INDEX CONCURRENTLY dbosui_ws_name_created ON dbos.workflow_status (name, created_at DESC);',
  executor:
    'CREATE INDEX CONCURRENTLY dbosui_ws_executor_created ON dbos.workflow_status (executor_id, created_at DESC);',
  version:
    'CREATE INDEX CONCURRENTLY dbosui_ws_version_created ON dbos.workflow_status (application_version, created_at DESC);',
  status:
    'CREATE INDEX CONCURRENTLY dbosui_ws_status_created ON dbos.workflow_status (status, created_at DESC);',
  queue:
    'CREATE INDEX CONCURRENTLY dbosui_ws_queue_created ON dbos.workflow_status (queue_name, created_at DESC) WHERE queue_name IS NOT NULL;',
  user: 'CREATE INDEX CONCURRENTLY dbosui_ws_user_created ON dbos.workflow_status (authenticated_user, created_at DESC) WHERE authenticated_user IS NOT NULL;',
}

export const trigramIndex =
  'CREATE INDEX CONCURRENTLY dbosui_ws_name_trgm ON dbos.workflow_status USING gin (name gin_trgm_ops);'

export type MeasureConfig = { id: string; label: string; indexes: string[] }

export const measureConfigs: readonly MeasureConfig[] = [
  { id: 'sdk', label: "SDK's indexes only", indexes: [] },
  { id: 'name', label: 'name recipe', indexes: [recipeIndexes.name as string] },
  { id: 'executor', label: 'executor recipe', indexes: [recipeIndexes.executor as string] },
  {
    id: 'version',
    label: 'application version recipe',
    indexes: [recipeIndexes.version as string],
  },
  { id: 'status', label: 'status recipe', indexes: [recipeIndexes.status as string] },
  { id: 'queue', label: 'queue recipe', indexes: [recipeIndexes.queue as string] },
  { id: 'user', label: 'user recipe', indexes: [recipeIndexes.user as string] },
  { id: 'all-six', label: 'all six recipes', indexes: Object.values(recipeIndexes) },
  { id: 'trigram', label: 'trigram index on name (pg_trgm GIN)', indexes: [trigramIndex] },
]

export type ContainsShape = {
  range: '1h' | '24h' | '7d'
  rangeMs: number
  label: string
  text: string
}

const hour = 3_600_000
const ranges = [
  { range: '1h', rangeMs: hour },
  { range: '24h', rangeMs: 24 * hour },
  { range: '7d', rangeMs: 168 * hour },
] as const
const texts = [
  { label: 'frequent', text: 'f_00' },
  { label: 'rare', text: 'rare_1' },
  { label: 'none', text: 'zzz' },
] as const

export const containsShapes: readonly ContainsShape[] = texts.flatMap((text) =>
  ranges.map((range) => ({ ...range, ...text })),
)

export type Spread = { median: number; min: number; max: number }

export function spread(samples: readonly number[]): Spread {
  if (samples.length === 0) {
    throw new RangeError('a spread needs at least one sample')
  }
  return {
    median: percentile(samples, 0.5),
    min: Math.min(...samples),
    max: Math.max(...samples),
  }
}

export type WriteResult = {
  config: string
  round: number
  buildSeconds: number
  sizeBytes: number
  workflowsPerSecond: number
  insertP50: number
  insertP95: number
  updateP50: number
  updateP95: number
  walBytesPerWorkflow: number
}

export type ContainsResult = {
  config: string
  shape: string
  samples: number[]
  timeouts: number
}

export type MeasureResults = {
  rows: number
  workflows: number
  writers: number
  rounds: number
  write: WriteResult[]
  contains: ContainsResult[]
}

function cell(values: number[], digits: number): string {
  const { median, min, max } = spread(values)
  return `${median.toFixed(digits)} (${min.toFixed(digits)} to ${max.toFixed(digits)})`
}

export function renderMeasureMarkdown(results: MeasureResults): string {
  const lines = [
    `# Index write cost and trigram search, measured at ${results.rows.toLocaleString('en-US')} rows`,
    '',
    `${results.workflows.toLocaleString('en-US')} workflows per run, ${results.writers} concurrent writers, ${results.rounds} rounds. Each cell is the median over the rounds, with the minimum and maximum in brackets.`,
    '',
    '| Configuration | Workflows per second | Insert p50 ms | Insert p95 ms | Update p50 ms | Update p95 ms | WAL bytes per workflow | Build s | Size MB |',
    '| ------------- | -------------------- | ------------- | ------------- | ------------- | ------------- | ---------------------- | ------- | ------- |',
  ]
  for (const config of measureConfigs) {
    const runs = results.write.filter((run) => run.config === config.id)
    if (runs.length === 0) {
      continue
    }
    const of = (pick: (run: WriteResult) => number) => runs.map(pick)
    lines.push(
      `| ${config.label} | ${cell(
        of((run) => run.workflowsPerSecond),
        0,
      )} | ${cell(
        of((run) => run.insertP50),
        2,
      )} | ${cell(
        of((run) => run.insertP95),
        2,
      )} | ${cell(
        of((run) => run.updateP50),
        2,
      )} | ${cell(
        of((run) => run.updateP95),
        2,
      )} | ${cell(
        of((run) => run.walBytesPerWorkflow),
        0,
      )} | ${cell(
        of((run) => run.buildSeconds),
        1,
      )} | ${cell(
        of((run) => run.sizeBytes / 1e6),
        0,
      )} |`,
    )
  }
  lines.push(
    '',
    '| Contains shape | Without the trigram index p50 ms | p95 ms | With it p50 ms | p95 ms |',
    '| -------------- | -------------------------------- | ------ | -------------- | ------ |',
  )
  for (const shape of containsShapes) {
    const shapeId = `${shape.label}/${shape.range}`
    const cells = ['sdk', 'trigram'].flatMap((config) => {
      const found = results.contains.find(
        (item) => item.config === config && item.shape === shapeId,
      )
      if (found === undefined || found.samples.length === 0) {
        return ['not measured', 'not measured']
      }
      const timeouts = found.timeouts > 0 ? ` (${found.timeouts} timeouts at the limit)` : ''
      return [
        percentile(found.samples, 0.5).toFixed(1),
        `${percentile(found.samples, 0.95).toFixed(1)}${timeouts}`,
      ]
    })
    lines.push(`| ${shapeId} | ${cells.join(' | ')} |`)
  }
  return `${lines.join('\n')}\n`
}

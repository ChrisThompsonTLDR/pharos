import { createHash } from 'node:crypto'
import pg from 'pg'

export type DeepCursor = { label: string; createdAt: number; id: string }

export type Facts = {
  rows: number
  thin: number
  nowMs: number
  oldestMs: number
  newestMs: number
  commonNames: string[]
  midNames: string[]
  rareNames: string[]
  missingName: string
  currentVersions: string[]
  oldVersions: string[]
  currentExecutors: string[]
  retiredExecutors: string[]
  commonQueues: string[]
  rareQueues: string[]
  users: string[]
  applications: string[]
  recentIds: string[]
  bulkIds: string[]
  oldIds: string[]
  newestId: string
  oldestId: string
  cursors: DeepCursor[]
  childRoot: string
  childLeaf: string
  forkRoot: string
  forkLeaf: string
  forkMiddle: string
  stepsBig: string
  steps100: string
  steps5: string
  payloadBig: string
  communication: string
  streamKeys: string[]
}

export type LoadRecord = { rows: number; thin: number; nowMs: number; schemaVersion: number }

export function workflowId(index: number): string {
  const hex = createHash('md5').update(`wf${index}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function pick<T>(values: readonly T[], count: number, what: string): T[] {
  if (values.length < count) {
    throw new Error(
      `the generated data holds only ${values.length} ${what}, the sweep needs ${count}`,
    )
  }
  return values.slice(0, count)
}

export const deepDepths: readonly { label: string; depth: number }[] = [
  { label: 'deep-10k', depth: 10_000 },
  { label: 'deep-500k', depth: 500_000 },
  { label: 'deep-2m', depth: 2_000_000 },
  { label: 'deep-4m', depth: 4_000_000 },
  { label: 'deep-9m', depth: 9_000_000 },
]

export const minimumRows = 1_000_000

export async function collectFacts(adminDatabaseUrl: string, load: LoadRecord): Promise<Facts> {
  if (load.rows < minimumRows) {
    throw new Error(
      `the sweep needs at least ${minimumRows} rows (it picks 5 distinct rare workflow names, which the generator makes at 0.002 percent of rows), and this run generated ${load.rows}`,
    )
  }
  const client = new pg.Client({ connectionString: adminDatabaseUrl })
  await client.connect()
  try {
    const day = 86_400_000
    const counted = await client.query<{ hour: string; day: string }>(
      'SELECT count(*) FILTER (WHERE created_at > $1) AS hour, count(*) FILTER (WHERE created_at > $2) AS day FROM dbos.workflow_status WHERE created_at > $2',
      [load.nowMs - 3_600_000, load.nowMs - day],
    )
    const lastHour = Number(counted.rows[0]?.hour)
    const lastDay = Number(counted.rows[0]?.day)
    if (lastHour < load.rows * 0.06 || lastHour > load.rows * 0.1) {
      throw new Error(
        `the last hour of the data holds ${lastHour} rows, outside 6 to 10 percent of ${load.rows} (the research generated 8 percent): the generator's clock and the sweep's disagree`,
      )
    }
    if (lastDay < load.rows * 0.22 || lastDay > load.rows * 0.28) {
      throw new Error(
        `the last 24 hours of the data hold ${lastDay} rows, outside 22 to 28 percent of ${load.rows} (the research generated 25 percent)`,
      )
    }
    const recent = await client.query<{ name: string; c: string }>(
      'SELECT name, count(*) AS c FROM dbos.workflow_status WHERE created_at > $1 GROUP BY name ORDER BY c DESC, name',
      [load.nowMs - day],
    )
    const total = recent.rows.reduce((sum, row) => sum + Number(row.c), 0)
    const regular = recent.rows.filter((row) => row.name.startsWith('wf_'))
    const target = total / 1000
    const mid = [...regular].sort(
      (a, b) => Math.abs(Number(a.c) - target) - Math.abs(Number(b.c) - target),
    )
    const rareScan = await client.query<{ name: string }>(
      "SELECT DISTINCT name FROM dbos.workflow_status WHERE name LIKE 'rare\\_%' ORDER BY name",
    )
    const bounds = await client.query<{ oldest: string; newest: string }>(
      "SELECT min(created_at) AS oldest, max(created_at) AS newest FROM dbos.workflow_status WHERE workflow_uuid NOT LIKE 'fx-%'",
    )
    const presentVersions = await client.query<{ application_version: string }>(
      'SELECT application_version FROM dbos.workflow_status WHERE created_at > $1 GROUP BY application_version ORDER BY count(*) DESC, application_version',
      [load.nowMs - day],
    )
    const present = new Set(presentVersions.rows.map((row) => row.application_version))
    const versions = await client.query<{ version_name: string }>(
      'SELECT version_name FROM dbos.application_versions ORDER BY version_timestamp DESC',
    )
    const hour = await client.query<{ executor_id: string }>(
      'SELECT executor_id FROM dbos.workflow_status WHERE created_at > $1 GROUP BY executor_id ORDER BY count(*) DESC, executor_id LIMIT 6',
      [load.nowMs - 3_600_000],
    )
    const oldest = await client.query<{ executor_id: string; workflow_uuid: string }>(
      "SELECT DISTINCT ON (executor_id) executor_id, workflow_uuid FROM (SELECT executor_id, workflow_uuid FROM dbos.workflow_status WHERE workflow_uuid NOT LIKE 'fx-%' ORDER BY created_at ASC LIMIT 5000) o ORDER BY executor_id, workflow_uuid",
    )
    const queues = await client.query<{ name: string }>(
      'SELECT name FROM dbos.queues ORDER BY name',
    )
    const oldestMs = Number(bounds.rows[0]?.oldest)
    const newestMs = Number(bounds.rows[0]?.newest)
    if (!Number.isSafeInteger(oldestMs) || !Number.isSafeInteger(newestMs)) {
      throw new Error('the workflow table holds no regular rows')
    }
    const retired = oldest.rows.map((row) => row.executor_id)
    const spread = (from: number, to: number, count: number): number[] =>
      Array.from({ length: count }, (_, index) => {
        const raw = from + Math.floor(((to - from) * (index + 0.5)) / count)
        return load.thin === 1 ? raw : Math.floor(raw / load.thin) * load.thin
      })
    const bulkRows = await client.query<{ workflow_uuid: string }>(
      'SELECT workflow_uuid FROM dbos.workflow_status WHERE created_at > $1 ORDER BY created_at DESC LIMIT 10000',
      [load.nowMs - day],
    )
    if (bulkRows.rows.length < 10_000) {
      throw new Error(
        `the last 24 hours hold only ${bulkRows.rows.length} workflows, the bulk shapes need 10,000`,
      )
    }
    const recentIds = spread(Math.floor(load.rows * 0.76), load.rows - 1, 40).map(workflowId)
    const oldIds = spread(1_000, Math.floor(load.rows * 0.5), 40).map(workflowId)
    const cursors: DeepCursor[] = []
    for (const { label, depth } of deepDepths) {
      const index = Math.max(1, load.rows - Math.min(depth, Math.floor(load.rows * 0.9)))
      const row = await client.query<{ created_at: string }>(
        'SELECT loadtest.created_ms($1::bigint, $2::bigint, $3::bigint) AS created_at',
        [index, load.rows, load.nowMs],
      )
      cursors.push({ label, createdAt: Number(row.rows[0]?.created_at), id: workflowId(index) })
    }
    const newestIndex = load.rows - 1
    return {
      rows: load.rows,
      thin: load.thin,
      nowMs: load.nowMs,
      oldestMs,
      newestMs,
      commonNames: pick(
        regular.map((row) => row.name),
        5,
        'common workflow names',
      ),
      midNames: pick(
        mid.map((row) => row.name),
        5,
        'mid-frequency workflow names',
      ),
      rareNames: pick(
        rareScan.rows.map((row) => row.name),
        5,
        'rare workflow names',
      ),
      missingName: 'no_such_workflow_name',
      currentVersions: pick([...present], 1, 'application versions with rows in the last 24 hours'),
      oldVersions: pick(
        [...versions.rows]
          .reverse()
          .map((row) => row.version_name)
          .filter((name) => !present.has(name)),
        3,
        'application versions with no rows in the last 24 hours',
      ),
      currentExecutors: pick(
        hour.rows.map((row) => row.executor_id),
        3,
        'current executors',
      ),
      retiredExecutors: pick(retired, 3, 'retired executors'),
      commonQueues: ['queue_0', 'queue_1', 'queue_2'],
      rareQueues: pick(
        [...queues.rows].reverse().map((row) => row.name),
        2,
        'queues',
      ),
      users: ['user_1', 'user_37', 'user_123', 'user_250', 'user_499'],
      applications: ['orders', 'billing', 'notify'],
      recentIds,
      bulkIds: bulkRows.rows.map((row) => row.workflow_uuid),
      oldIds,
      newestId: workflowId(newestIndex),
      oldestId: workflowId(0),
      cursors,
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
  } finally {
    await client.end()
  }
}

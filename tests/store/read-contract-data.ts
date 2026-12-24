import { randomBytes } from 'node:crypto'
import type pg from 'pg'

export const base = 1_800_000_000_000
export const coreRange = { fromMs: base, toMs: base + 3_600_000 }
export const inlineLimit = 262_144
export const loadCeiling = 16_777_216
export const overRows = 10_001
export const exactRows = 10_000
export const overStart = base - 30_000_000_000
export const exactStart = base - 20_000_000_000
export const overRange = { fromMs: overStart, toMs: overStart + overRows }
export const exactRange = { fromMs: exactStart, toMs: exactStart + exactRows }
export const chainLength = 52
export const deepLength = 1_002
export const bigParentChildren = 201
export const stepsPaged = 450
export const stepsCapped = 10_001
export const extraSchedules = 1_001
export const extraQueues = 1_001
export const bulkQueues = 51
export const wideRows = 600
export const wideStart = base - 10_000_000_000
export const wideRange = { fromMs: wideStart, toMs: wideStart + wideRows }
export const pageBudgetBytes = 1_048_576
export const communicationPage = 200
export const closedMarker = '"__DBOS_STREAM_CLOSED__"'
export const nullTopic = '__null__topic__'

export type SeedWorkflow = {
  id: string
  createdAt: number
  updatedAt: number
  status: string
  name: string
  queue: string | null
  executor: string | null
  version: string | null
  application: string | null
  user: string | null
  startedAt: number | null
  completedAt: number | null
  parentId: string | null
  forkedFrom: string | null
  recoveryAttempts: number
  serialization: string | null
  inputs: string | null
  output: string | null
  error: string | null
  splitInput: string | null
  splitOutput: string | null
  splitError: string | null
}

export type SeedStep = {
  workflowId: string
  number: number
  name: string
  startedAt: number | null
  completedAt: number | null
  error: string | null
  child: string | null
}

export type SeedQueue = {
  name: string
  concurrency: number | null
  workerConcurrency: number | null
  rateLimit: { limit: number; periodSec: number } | null
  partitionConcurrency: number | null
  partitionWorkerConcurrency: number | null
  partitionRateLimit: { limit: number; periodSec: number } | null
  pollingIntervalSec: number
  application: string | null
}

export type SeedSchedule = {
  automaticBackfill: boolean
  name: string
  workflow: string
  cron: string
  status: string
  queue: string | null
  application: string | null
  timezone: string | null
  context: string
  format: 'superjson' | 'pickle' | 'json'
}

export type Val = { serialization: string | null; text: string | null; bytes: number }
export type CommEvent = Val & { key: string }
export type CommHistory = Val & { step: number; key: string }
export type CommStream = Val & { key: string; offset: number }
export type CommNotification = Val & {
  id: string
  topic: string | null
  createdAt: number
  consumedBy: number | null
}
export type Communication = {
  workflow: string
  events: CommEvent[]
  history: CommHistory[]
  streams: CommStream[]
  notifications: CommNotification[]
}

export type Fixture = {
  p: string
  comm: Communication
  id: (suffix: string) => string
  workflows: SeedWorkflow[]
  steps: SeedStep[]
  schedules: SeedSchedule[]
  queues: string[]
  queueRows: SeedQueue[]
  oversized: { inlineEdge: string; inlineOver: string; errorOver: string; errorEdge: string }
  huge: { edge: string; over: string }
}

function json(text: string): Val {
  return { serialization: 'portable_json', text, bytes: Buffer.byteLength(text) }
}

function blob(bytes: number): Val {
  return { serialization: 'portable_json', text: null, bytes }
}

function pickled(): Val {
  return { serialization: 'py_pickle', text: 'gASVAQAAAAAAAAAu', bytes: 16 }
}

const pad = (n: number, width: number) => String(n).padStart(width, '0')

function communication(workflow: string): Communication {
  const events: CommEvent[] = []
  for (let i = 0; i < 200; i += 1) {
    events.push({ key: `e-${pad(i, 3)}`, ...json(`"v${i}"`) })
  }
  events.push({ key: 'e-050-big', ...blob(inlineLimit + 1) })
  events.push({ key: 'e-051-pickle', ...pickled() })
  for (const n of [150, 151, 152, 153, 154]) {
    events.push({ key: `e-${n}-wide`, ...blob(inlineLimit) })
  }
  events.push({ key: 'e-zz-huge', ...blob(loadCeiling + 1) })

  const history: CommHistory[] = []
  for (let i = 0; i < 200; i += 1) {
    history.push({ step: Math.floor(i / 20) + 1, key: `h-${pad(i % 20, 2)}`, ...json(`"h${i}"`) })
  }
  history.push({ step: 5, key: 'h-big', ...blob(inlineLimit + 1) })
  history.push({ step: 5, key: 'h-pickle', ...pickled() })

  const streams: CommStream[] = []
  for (let k = 0; k <= 200; k += 1) {
    streams.push({ key: `s-${pad(k, 3)}`, offset: 0, ...json('"first"') })
  }
  for (let o = 0; o < 205; o += 1) {
    const value = o === 10 ? pickled() : o === 11 ? blob(inlineLimit + 1) : json(`"d${o}"`)
    streams.push({ key: 'v-vals', offset: o, ...value })
  }
  streams.push({ key: 'v-vals', offset: 205, ...json(closedMarker) })

  const notifications: CommNotification[] = []
  for (let i = 0; i < 202; i += 1) {
    const value = i === 10 ? pickled() : i === 11 ? blob(inlineLimit + 1) : json(`"m${i}"`)
    notifications.push({
      id: `n-${pad(i, 3)}`,
      topic: i % 3 === 0 ? null : `topic-${i % 3}`,
      createdAt: base + 100 + i,
      consumedBy: i % 2 === 0 ? i : null,
      ...value,
    })
  }
  return { workflow, events, history, streams, notifications }
}

function partial(
  id: string,
  createdAt: number,
  rest: Partial<SeedWorkflow> & { name: string },
): SeedWorkflow {
  return {
    id,
    createdAt,
    updatedAt: createdAt,
    status: 'SUCCESS',
    queue: null,
    executor: 'exec-1',
    version: 'v1',
    application: 'shop',
    user: null,
    startedAt: null,
    completedAt: null,
    parentId: null,
    forkedFrom: null,
    recoveryAttempts: 0,
    serialization: 'portable_json',
    inputs: null,
    output: null,
    error: null,
    splitInput: null,
    splitOutput: null,
    splitError: null,
    ...rest,
  }
}

export function buildFixture(version: number): Fixture {
  const p = `v${version}-${randomBytes(4).toString('hex')}`
  const id = (suffix: string) => `${p}-${suffix}`
  const at = (seconds: number) => base + seconds * 1_000
  const workflows: SeedWorkflow[] = []
  const steps: SeedStep[] = []
  const add = (suffix: string, seconds: number, rest: Partial<SeedWorkflow> & { name: string }) => {
    const workflow = partial(id(suffix), at(seconds), rest)
    workflows.push(workflow)
    return workflow
  }
  const step = (suffix: string, number: number, rest: Partial<SeedStep> = {}) => {
    steps.push({
      workflowId: id(suffix),
      number,
      name: `step_${number}`,
      startedAt: null,
      completedAt: null,
      error: null,
      child: null,
      ...rest,
    })
  }

  add('mixed', 0, { name: 'ReFundX' })
  add('special', 0.5, { name: 'rate%_limit' })
  add('ok1', 1, {
    name: 'checkout',
    user: 'alice',
    startedAt: at(1) + 5,
    completedAt: at(1) + 105,
    updatedAt: at(1) + 105,
    inputs: '{"positionalArgs":[1]}',
    output: '"done"',
  })
  add('ok2', 2, {
    name: 'checkout',
    queue: 'payments',
    executor: 'exec-2',
    version: 'v2',
    user: 'bob',
    startedAt: at(2) + 200,
    completedAt: at(2) + 500,
    updatedAt: at(2) + 500,
    serialization: 'js_superjson',
    splitInput: '{"json":[2]}',
    splitOutput: '{"json":"ok"}',
  })
  add('err1', 3, {
    name: 'refund',
    status: 'ERROR',
    queue: 'payments',
    application: 'billing',
    startedAt: at(3) + 10,
    completedAt: at(3) + 310,
    updatedAt: at(3) + 310,
    recoveryAttempts: 2,
    error: 'boom: card declined',
  })
  add('err2', 4, {
    name: 'refund',
    status: 'ERROR',
    executor: 'exec-2',
    version: 'v2',
    application: 'billing',
    user: 'alice',
    startedAt: at(4) + 100,
    completedAt: at(4) + 200,
    updatedAt: at(4) + 200,
    splitError: 'split failure',
  })
  add('pend', 5, {
    name: 'ship',
    status: 'PENDING',
    queue: 'shipping',
    executor: 'exec-2',
    version: 'v2',
    user: 'bob',
    startedAt: at(5) + 10,
    updatedAt: at(5) + 10,
  })
  add('enq1', 6, {
    name: 'ship',
    status: 'ENQUEUED',
    queue: 'shipping',
    executor: null,
    version: 'v2',
    application: null,
  })
  add('enq2', 7, {
    name: 'ship',
    status: 'ENQUEUED',
    queue: 'payments',
    executor: null,
    application: null,
  })
  add('canc', 8, { name: 'checkout', status: 'CANCELLED', queue: 'payments' })
  add('maxr', 9, {
    name: 'ship',
    status: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
    startedAt: at(9) + 10,
    completedAt: at(9) + 510,
    updatedAt: at(9) + 510,
    recoveryAttempts: 9,
  })
  add('parent', 10, {
    name: 'orchestrate',
    status: 'PENDING',
    startedAt: at(10) + 10,
    updatedAt: at(10) + 10,
  })
  add('child1', 11, {
    name: 'charge',
    parentId: id('parent'),
    startedAt: at(11) + 10,
    completedAt: at(11) + 20,
    updatedAt: at(11) + 20,
  })
  add('child2', 12, {
    name: 'charge',
    status: 'ERROR',
    parentId: id('parent'),
    startedAt: at(12) + 10,
    completedAt: at(12) + 30,
    updatedAt: at(12) + 30,
    error: 'child failed',
  })
  add('grand', 13, {
    name: 'charge',
    parentId: id('child1'),
    startedAt: at(13) + 10,
    completedAt: at(13) + 15,
    updatedAt: at(13) + 15,
  })
  add('fork1', 14, {
    name: 'checkout',
    forkedFrom: id('ok1'),
    startedAt: at(14) + 1,
    completedAt: at(14) + 50,
    updatedAt: at(14) + 50,
  })
  add('fork2', 15, {
    name: 'checkout',
    forkedFrom: id('fork1'),
    startedAt: at(15) + 1,
    completedAt: at(15) + 40,
    updatedAt: at(15) + 40,
  })
  add('orphan', 16, { name: 'checkout', parentId: id('gone') })
  add('loopa', 17, { name: 'loop', parentId: id('loopb') })
  add('loopb', 18, { name: 'loop', parentId: id('loopa') })
  add('pickle', 19, {
    name: 'legacy',
    serialization: 'py_pickle',
    inputs: 'gASVBQAAAAAAAAB9lC4=',
    output: 'gASVBQAAAAAAAAB9lC4=',
  })
  add('inline-edge', 20, { name: 'payload' })
  add('inline-over', 21, { name: 'payload' })
  add('error-over', 22, { name: 'payload', status: 'ERROR' })
  add('error-edge', 23, { name: 'payload', status: 'ERROR' })
  add('huge-edge', 24, { name: 'payload' })
  add('huge-over', 25, { name: 'payload' })
  add('steps-paged', 26, { name: 'bulkwork' })
  add('steps-capped', 27, { name: 'bulkwork' })
  add('big-parent', 28, { name: 'fanout' })
  for (const n of [1, 2]) {
    add(`unserved${n}`, 32 + n, {
      name: 'ship',
      status: 'ENQUEUED',
      queue: 'zz-unserved',
      executor: null,
      application: null,
    })
  }
  add('comm', 30, { name: 'talker' })
  for (let i = 0; i < bigParentChildren; i += 1) {
    workflows.push(
      partial(id(`kid-${i}`), at(29) + i, {
        name: 'kid',
        parentId: id('big-parent'),
        startedAt: at(29) + i,
        completedAt: at(29) + i + 2,
        updatedAt: at(29) + i + 2,
      }),
    )
  }
  for (let i = 0; i < chainLength; i += 1) {
    workflows.push(
      partial(id(`chain-${i}`), base + 10_000_000 + i, {
        name: 'chain',
        executor: null,
        parentId: i === 0 ? null : id(`chain-${i - 1}`),
      }),
    )
  }
  for (let i = 0; i < deepLength; i += 1) {
    workflows.push(
      partial(id(`deep-${i}`), base + 20_000_000 + i, {
        name: 'deep',
        executor: null,
        parentId: i === 0 ? null : id(`deep-${i - 1}`),
      }),
    )
  }

  step('ok1', 1, { startedAt: at(1) + 5, completedAt: at(1) + 25 })
  step('ok1', 2, { startedAt: at(1) + 25, completedAt: at(1) + 60 })
  step('ok1', 3, { startedAt: at(1) + 60, completedAt: at(1) + 105 })
  step('err1', 1, { startedAt: at(3) + 10, completedAt: at(3) + 60 })
  step('err1', 2, { startedAt: at(3) + 60, completedAt: at(3) + 310, error: 'step failed' })
  step('pend', 1, { startedAt: at(5) + 10, completedAt: at(5) + 40 })
  step('pend', 2, { startedAt: at(5) + 40 })
  step('parent', 1, { startedAt: at(10) + 10, completedAt: at(10) + 12, child: id('child1') })
  step('parent', 2, { startedAt: at(10) + 12, completedAt: at(10) + 14, child: id('child2') })

  const schedules: SeedSchedule[] = [
    {
      name: id('nightly-a'),
      workflow: 'nightly_report',
      cron: '0 3 * * *',
      status: 'ACTIVE',
      queue: 'payments',
      application: 'shop',
      timezone: 'UTC',
      context: '{"json":{},"__dbos_serializer":"superjson"}',
      format: 'superjson',
      automaticBackfill: false,
    },
    {
      name: id('nightly-b'),
      workflow: 'nightly_report',
      cron: '*/5 * * * *',
      status: 'PAUSED',
      queue: null,
      application: null,
      timezone: null,
      context: 'gAWVBQAAAAAAAAB9lC4=',
      format: 'pickle',
      automaticBackfill: true,
    },
    {
      name: id('nightly-c'),
      workflow: 'weekly_digest',
      cron: '0 0 * * 1',
      status: 'ACTIVE',
      queue: null,
      application: 'billing',
      timezone: 'Europe/Berlin',
      context: '{"plain":true}',
      format: 'json',
      automaticBackfill: false,
    },
  ]

  return {
    p,
    id,
    comm: communication(id('comm')),
    workflows,
    steps,
    schedules,
    queues: ['audit', 'payments', 'shipping'],
    queueRows: [
      {
        name: 'audit',
        concurrency: null,
        workerConcurrency: null,
        rateLimit: null,
        partitionConcurrency: null,
        partitionWorkerConcurrency: null,
        partitionRateLimit: null,
        pollingIntervalSec: 1,
        application: null,
      },
      {
        name: 'payments',
        concurrency: 7,
        workerConcurrency: 3,
        rateLimit: { limit: 10, periodSec: 60 },
        partitionConcurrency: null,
        partitionWorkerConcurrency: null,
        partitionRateLimit: null,
        pollingIntervalSec: 2.5,
        application: 'shop',
      },
      {
        name: 'shipping',
        concurrency: null,
        workerConcurrency: null,
        rateLimit: null,
        partitionConcurrency: 2,
        partitionWorkerConcurrency: 1,
        partitionRateLimit: { limit: 4, periodSec: 30 },
        pollingIntervalSec: 1,
        application: 'billing',
      },
    ],
    oversized: {
      inlineEdge: id('inline-edge'),
      inlineOver: id('inline-over'),
      errorOver: id('error-over'),
      errorEdge: id('error-edge'),
    },
    huge: { edge: id('huge-edge'), over: id('huge-over') },
  }
}

type Cell = (w: SeedWorkflow) => string | number | null

const workflowColumns: readonly (readonly [string, string, Cell])[] = [
  ['workflow_uuid', 'text', (w: SeedWorkflow) => w.id],
  ['status', 'text', (w: SeedWorkflow) => w.status],
  ['name', 'text', (w: SeedWorkflow) => w.name],
  ['queue_name', 'text', (w: SeedWorkflow) => w.queue],
  ['executor_id', 'text', (w: SeedWorkflow) => w.executor],
  ['application_version', 'text', (w: SeedWorkflow) => w.version],
  ['application_name', 'text', (w: SeedWorkflow) => w.application],
  ['authenticated_user', 'text', (w: SeedWorkflow) => w.user],
  ['created_at', 'bigint', (w: SeedWorkflow) => w.createdAt],
  ['updated_at', 'bigint', (w: SeedWorkflow) => w.updatedAt],
  ['started_at_epoch_ms', 'bigint', (w: SeedWorkflow) => w.startedAt],
  ['completed_at', 'bigint', (w: SeedWorkflow) => w.completedAt],
  ['parent_workflow_id', 'text', (w: SeedWorkflow) => w.parentId],
  ['forked_from', 'text', (w: SeedWorkflow) => w.forkedFrom],
  ['recovery_attempts', 'bigint', (w: SeedWorkflow) => w.recoveryAttempts],
  ['serialization', 'text', (w: SeedWorkflow) => w.serialization],
  ['inputs', 'text', (w: SeedWorkflow) => w.inputs],
  ['output', 'text', (w: SeedWorkflow) => w.output],
  ['error', 'text', (w: SeedWorkflow) => w.error],
]

async function insertWorkflows(client: pg.Client, rows: readonly SeedWorkflow[]) {
  const names = workflowColumns.map(([name]) => name).join(', ')
  const unnests = workflowColumns.map(([, type], i) => `$${i + 1}::${type}[]`).join(', ')
  await client.query(
    `INSERT INTO dbos.workflow_status (${names}) SELECT * FROM unnest(${unnests})`,
    workflowColumns.map(([, , read]) => rows.map(read)),
  )
}

async function insertSplit(client: pg.Client, rows: readonly SeedWorkflow[]) {
  const inputs = rows.filter((w) => w.splitInput !== null)
  await client.query(
    'INSERT INTO dbos.workflow_input (workflow_uuid, inputs) SELECT * FROM unnest($1::text[], $2::text[])',
    [inputs.map((w) => w.id), inputs.map((w) => w.splitInput)],
  )
  const outputs = rows.filter((w) => w.splitOutput !== null || w.splitError !== null)
  await client.query(
    'INSERT INTO dbos.workflow_output (workflow_uuid, output, error) SELECT * FROM unnest($1::text[], $2::text[], $3::text[])',
    [outputs.map((w) => w.id), outputs.map((w) => w.splitOutput), outputs.map((w) => w.splitError)],
  )
}

async function insertSteps(client: pg.Client, rows: readonly SeedStep[]) {
  await client.query(
    `INSERT INTO dbos.operation_outputs
       (workflow_uuid, function_id, function_name, started_at_epoch_ms, completed_at_epoch_ms, error, child_workflow_id)
     SELECT * FROM unnest($1::text[], $2::int[], $3::text[], $4::bigint[], $5::bigint[], $6::text[], $7::text[])`,
    [
      rows.map((s) => s.workflowId),
      rows.map((s) => s.number),
      rows.map((s) => s.name),
      rows.map((s) => s.startedAt),
      rows.map((s) => s.completedAt),
      rows.map((s) => s.error),
      rows.map((s) => s.child),
    ],
  )
}

async function generatedSteps(client: pg.Client, workflowId: string, count: number, from: number) {
  await client.query(
    `INSERT INTO dbos.operation_outputs
       (workflow_uuid, function_id, function_name, started_at_epoch_ms, completed_at_epoch_ms)
     SELECT $1::text, i, 'gen_' || i, $2::bigint + i, $2::bigint + i + 1
       FROM generate_series(1, $3::int) AS i`,
    [workflowId, from, count],
  )
}

async function oversize(client: pg.Client, fixture: Fixture) {
  const { inlineEdge, inlineOver, errorOver, errorEdge } = fixture.oversized
  const sets: [string, string, number][] = [
    [inlineEdge, 'output', inlineLimit],
    [inlineOver, 'output', inlineLimit + 1],
    [errorOver, 'error', inlineLimit + 1],
    [errorEdge, 'error', inlineLimit],
    [fixture.huge.edge, 'output', loadCeiling],
    [fixture.huge.over, 'output', loadCeiling + 1],
  ]
  for (const [workflowId, column, bytes] of sets) {
    await client.query(
      `UPDATE dbos.workflow_status SET ${column} = repeat('x', $2::int) WHERE workflow_uuid = $1`,
      [workflowId, bytes],
    )
  }
}

async function insertBulk(client: pg.Client, fixture: Fixture) {
  const sets: [number, number, string][] = [
    [overRows, overStart, 'bo'],
    [exactRows, exactStart, 'be'],
  ]
  for (const [rows, start, label] of sets) {
    await client.query(
      `INSERT INTO dbos.workflow_status
         (workflow_uuid, status, name, queue_name, executor_id, application_version, application_name,
          created_at, updated_at, started_at_epoch_ms, completed_at, serialization)
       SELECT $1::text || '-' || $2::text || '-' || lpad(i::text, 6, '0'),
              'SUCCESS',
              'bulk-' || $2::text || '-' || (i % $5::int),
              'bq-' || $2::text || '-' || (i % $6::int),
              'bulk-exec',
              'vb',
              'bulkapp',
              $3::bigint + i,
              $3::bigint + i + 10,
              $3::bigint + i + (i % 7),
              $3::bigint + i + (i % 7) + 10,
              'portable_json'
         FROM generate_series(0, $4::int - 1) AS i`,
      [fixture.p, label, start, rows, bulkQueues, bulkQueues],
    )
  }
}

async function insertWide(client: pg.Client, fixture: Fixture) {
  await client.query(
    `INSERT INTO dbos.workflow_status
       (workflow_uuid, status, name, application_version, created_at, updated_at, serialization)
     SELECT $1::text || '-bw-' || lpad(i::text, 6, '0'), 'SUCCESS', 'wide-' || lpad(i::text, 4, '0'),
            'vw', $2::bigint + i, $2::bigint + i, 'portable_json'
       FROM generate_series(0, $3::int - 1) AS i`,
    [fixture.p, wideStart, wideRows],
  )
}

export function bulkId(fixture: Fixture, label: 'bo' | 'be', i: number): string {
  return `${fixture.p}-${label}-${String(i).padStart(6, '0')}`
}

async function insertEdges(client: pg.Client, fixture: Fixture) {
  await client.query(
    `INSERT INTO dbos.workflow_schedules
       (schedule_id, schedule_name, workflow_name, schedule, status, context, queue_name,
        application_name, cron_timezone, automatic_backfill)
     SELECT * FROM unnest($1::text[], $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
                          $6::text[], $7::text[], $8::text[], $9::boolean[])`,
    [
      fixture.schedules.map((s) => s.name),
      fixture.schedules.map((s) => s.workflow),
      fixture.schedules.map((s) => s.cron),
      fixture.schedules.map((s) => s.status),
      fixture.schedules.map((s) => s.context),
      fixture.schedules.map((s) => s.queue),
      fixture.schedules.map((s) => s.application),
      fixture.schedules.map((s) => s.timezone),
      fixture.schedules.map((s) => s.automaticBackfill),
    ],
  )
  await client.query(
    `INSERT INTO dbos.workflow_schedules
       (schedule_id, schedule_name, workflow_name, schedule, context)
     SELECT $1::text || '-zsched' || lpad(i::text, 5, '0'), $1::text || '-zsched' || lpad(i::text, 5, '0'),
            'extra', '0 0 * * *', '{}'
       FROM generate_series(1, $2::int) AS i`,
    [fixture.p, extraSchedules],
  )
  const queues = fixture.queueRows
  await client.query(
    `INSERT INTO dbos.queues
       (name, concurrency, worker_concurrency, rate_limit_max, rate_limit_period_sec, partition_queue,
        partition_concurrency, partition_worker_concurrency, partition_rate_limit_max,
        partition_rate_limit_period_sec, polling_interval_sec, application_name)
     SELECT * FROM unnest($1::text[], $2::int[], $3::int[], $4::int[], $5::float8[], $6::boolean[],
                          $7::int[], $8::int[], $9::int[], $10::float8[], $11::float8[], $12::text[])`,
    [
      queues.map((q) => q.name),
      queues.map((q) => q.concurrency),
      queues.map((q) => q.workerConcurrency),
      queues.map((q) => q.rateLimit?.limit ?? null),
      queues.map((q) => q.rateLimit?.periodSec ?? null),
      queues.map((q) => q.partitionConcurrency !== null || q.partitionRateLimit !== null),
      queues.map((q) => q.partitionConcurrency),
      queues.map((q) => q.partitionWorkerConcurrency),
      queues.map((q) => q.partitionRateLimit?.limit ?? null),
      queues.map((q) => q.partitionRateLimit?.periodSec ?? null),
      queues.map((q) => q.pollingIntervalSec),
      queues.map((q) => q.application),
    ],
  )
  await client.query(
    `INSERT INTO dbos.queues (name) SELECT 'zq' || lpad(i::text, 4, '0') FROM generate_series(1, $1::int) AS i`,
    [extraQueues],
  )
  await insertCommunication(client, fixture.comm)
}

async function insertCommunication(client: pg.Client, comm: Communication) {
  const value = (rows: readonly Val[], at: number) => [
    rows.map((r) => r.text),
    rows.map((r) => r.bytes),
    rows.map((r) => r.serialization),
    at,
  ]
  const text = "CASE WHEN u.t IS NULL THEN repeat('x', u.b) ELSE u.t END"
  const { events, history, streams, notifications } = comm
  await client.query(
    `INSERT INTO dbos.workflow_events (workflow_uuid, key, value, serialization)
     SELECT $1::text, u.k, ${text}, u.s
       FROM unnest($2::text[], $3::text[], $4::int[], $5::text[]) AS u(k, t, b, s)`,
    [comm.workflow, events.map((r) => r.key), ...value(events, 0).slice(0, 3)],
  )
  await client.query(
    `INSERT INTO dbos.workflow_events_history (workflow_uuid, function_id, key, value, serialization)
     SELECT $1::text, u.f, u.k, ${text}, u.s
       FROM unnest($2::int[], $3::text[], $4::text[], $5::int[], $6::text[]) AS u(f, k, t, b, s)`,
    [
      comm.workflow,
      history.map((r) => r.step),
      history.map((r) => r.key),
      ...value(history, 0).slice(0, 3),
    ],
  )
  await client.query(
    `INSERT INTO dbos.streams (workflow_uuid, key, value, "offset", serialization)
     SELECT $1::text, u.k, ${text}, u.o, u.s
       FROM unnest($2::text[], $3::int[], $4::text[], $5::int[], $6::text[]) AS u(k, o, t, b, s)`,
    [
      comm.workflow,
      streams.map((r) => r.key),
      streams.map((r) => r.offset),
      ...value(streams, 0).slice(0, 3),
    ],
  )
  await client.query(
    `INSERT INTO dbos.notifications
       (message_uuid, destination_uuid, topic, message, created_at_epoch_ms, consumed,
        consumed_by_function_id, serialization)
     SELECT u.i, $1::text, COALESCE(u.tp, $2::text), ${text}, u.c, u.cb IS NOT NULL, u.cb, u.s
       FROM unnest($3::text[], $4::text[], $5::bigint[], $6::int[], $7::text[], $8::int[], $9::text[])
            AS u(i, tp, c, cb, t, b, s)`,
    [
      comm.workflow,
      nullTopic,
      notifications.map((r) => r.id),
      notifications.map((r) => r.topic),
      notifications.map((r) => r.createdAt),
      notifications.map((r) => r.consumedBy),
      ...value(notifications, 0).slice(0, 3),
    ],
  )
}

export function communicationRows(comm: Communication) {
  return {
    workflow_events: comm.events.length,
    workflow_events_history: comm.history.length,
    streams: comm.streams.length,
    notifications: comm.notifications.length,
  }
}

export async function seed(client: pg.Client, fixture: Fixture): Promise<void> {
  await insertWorkflows(client, fixture.workflows)
  await insertSplit(client, fixture.workflows)
  await insertSteps(client, fixture.steps)
  await generatedSteps(client, fixture.id('steps-paged'), stepsPaged, base + 26_000)
  await generatedSteps(client, fixture.id('steps-capped'), stepsCapped, base + 27_000)
  await oversize(client, fixture)
  await insertBulk(client, fixture)
  await insertWide(client, fixture)
  await insertEdges(client, fixture)
  // Without statistics the 1,000 level descendants read took 7 to 9 s on pg17 and a background auto-analyze could change the plan mid-run (pg17 job 184651, PR 90).
  await client.query('ANALYZE dbos.workflow_status')
  await client.query('ANALYZE dbos.operation_outputs')
}

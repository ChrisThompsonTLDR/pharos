import { DBOS, DBOSClient } from '@dbos-inc/dbos-sdk'
import pg from 'pg'

const URL = process.env.DBOS_SYSTEM_DATABASE_URL
const APP_NAME = process.env.FIXTURE_APP_NAME
const APP_VERSION = process.env.FIXTURE_APP_VERSION
const MODE = process.argv[2]
const UNSUPPORTED_VERSION = 'unsupported-executor-version'
const STEPS_IN_LONG_WORKFLOW = 5000
const CHILDREN_IN_FAN_OUT = 300
const LARGE_PAYLOAD_BYTES = 300 * 1024

for (const [name, value] of Object.entries({ URL, APP_NAME, APP_VERSION, MODE })) {
  if (!value) throw new Error(`${name} is required`)
}

const validate = DBOS.registerStep(async (order) => order + 1, { name: 'validate' })
const charge = DBOS.registerStep(async (order) => order * 2, { name: 'charge' })
const ship = DBOS.registerStep(async (order) => `shipped-${order}`, { name: 'ship' })
const tick = DBOS.registerStep(async (n) => n, { name: 'tick' })
const alwaysFails = DBOS.registerStep(
  async (order) => {
    throw new Error(`payment declined for order ${order}`)
  },
  { name: 'always_fails', retriesAllowed: false },
)
const crashTheProcess = DBOS.registerStep(
  async () => {
    process.exit(17)
  },
  { name: 'crash_the_process' },
)

const childTask = DBOS.registerWorkflow(async (n) => tick(n), { name: 'child_task' })

const processOrder = DBOS.registerWorkflow(
  async (order) => {
    const checked = await validate(order)
    const charged = await charge(checked)
    await DBOS.setEvent('stage', 'validated')
    await DBOS.setEvent('stage', 'charged')
    await DBOS.writeStream('audit', `order ${order} charged`)
    await DBOS.writeStream('audit', `order ${order} shipped`)
    await DBOS.closeStream('audit')
    return { order, charged, shipment: await ship(order) }
  },
  { name: 'process_order' },
)

const failsAtStep = DBOS.registerWorkflow(
  async (order) => {
    await validate(order)
    await alwaysFails(order)
  },
  { name: 'fails_at_step' },
)

const parentWithChildren = DBOS.registerWorkflow(
  async (count) => {
    const handles = []
    for (let i = 0; i < count; i++) handles.push(await DBOS.startWorkflow(childTask)(i))
    let total = 0
    for (const h of handles) total += await h.getResult()
    return total
  },
  { name: 'parent_with_children' },
)

const longRunningSteps = DBOS.registerWorkflow(
  async (count) => {
    let total = 0
    for (let i = 0; i < count; i++) total += await tick(i)
    return total
  },
  { name: 'long_running_steps' },
)

const largePayload = DBOS.registerWorkflow(async (blob) => blob, { name: 'large_payload' })

const richPayload = DBOS.registerWorkflow(async (invoice) => invoice, { name: 'rich_payload' })

const waitsForMessage = DBOS.registerWorkflow(
  async (topic) => String(await DBOS.recv(topic, 86400)),
  {
    name: 'waits_for_message',
  },
)

const sleepsForADay = DBOS.registerWorkflow(
  async () => {
    await DBOS.sleep(86400 * 1000)
    return 'awake'
  },
  { name: 'sleeps_for_a_day' },
)

const crashesTheProcess = DBOS.registerWorkflow(
  async () => {
    await validate(1)
    if (MODE.startsWith('seed-crash')) await crashTheProcess()
  },
  { name: 'crashes_the_process', maxRecoveryAttempts: 1 },
)

async function withCounterDatabase(work) {
  const client = new pg.Client({ connectionString: URL })
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

async function ensureCounterTables() {
  await withCounterDatabase(async (client) => {
    await client.query(
      'create table if not exists public.fixture_step_runs (workflow_id text not null, step text not null, ran_at timestamptz not null default now())',
    )
    await client.query(
      'create table if not exists public.fixture_release (workflow_id text primary key)',
    )
  })
}

const countedStep = (name) =>
  DBOS.registerStep(
    async (workflowId) => {
      await withCounterDatabase((client) =>
        client.query('insert into public.fixture_step_runs (workflow_id, step) values ($1, $2)', [
          workflowId,
          name,
        ]),
      )
      return name.slice(-1)
    },
    { name },
  )
const countedA = countedStep('counted_a')
const countedB = countedStep('counted_b')
const countedC = countedStep('counted_c')

// DBOS.cancelWorkflow refuses to cancel its own workflow since SDK 5.8.0; a client, like the app's, does not.
async function cancelThroughClient(workflowId) {
  const client = await DBOSClient.create({ systemDatabaseUrl: URL })
  try {
    await client.cancelWorkflow(workflowId)
  } finally {
    await client.destroy()
  }
}

async function isReleased(workflowId) {
  const result = await withCounterDatabase((client) =>
    client.query('select 1 from public.fixture_release where workflow_id = $1', [workflowId]),
  )
  return result.rowCount === 1
}

DBOS.registerWorkflow(
  async (order, holdAfterB) => {
    const workflowId = DBOS.workflowID
    const first = await countedA(workflowId)
    const second = await countedB(workflowId)
    if (holdAfterB && !(await isReleased(workflowId))) {
      await cancelThroughClient(workflowId)
    }
    const third = await countedC(workflowId)
    return `${first}${second}${third}-${order}`
  },
  { name: 'counted_order' },
)

const nightlyReport = DBOS.registerWorkflow(
  async (scheduledAt, context) =>
    `report for ${scheduledAt.toISOString()} ${JSON.stringify(context)}`,
  { name: 'nightly_report' },
)

DBOS.setConfig({ name: APP_NAME, systemDatabaseUrl: URL, applicationVersion: APP_VERSION })

async function register() {
  await ensureCounterTables()
  await DBOS.registerQueue('ts-orders', { concurrency: 4 })
  await DBOS.registerQueue('ts-bulk', { workerConcurrency: 8 })
  await DBOS.registerQueue('ts-reports', {
    concurrency: 1,
    rateLimit: { limitPerPeriod: 5, periodSec: 60 },
  })
}

async function seedCrashStart() {
  await DBOS.launch()
  await register()
  await DBOS.startWorkflow(crashesTheProcess)()
  await new Promise((resolve) => setTimeout(resolve, 60000))
  throw new Error('the process should have crashed inside the step')
}

async function seedCrashRecover() {
  await DBOS.launch()
  await register()
  await new Promise((resolve) => setTimeout(resolve, 20000))
  process.exit(0)
}

async function seed() {
  await DBOS.launch()
  await register()

  const first = await DBOS.startWorkflow(processOrder)(1)
  await first.getResult()
  for (let n = 2; n < 5; n++) {
    await (await DBOS.startWorkflow(processOrder, { queueName: 'ts-orders' })(n)).getResult()
  }

  try {
    await (await DBOS.startWorkflow(failsAtStep)(7)).getResult()
  } catch {}

  await (await DBOS.startWorkflow(parentWithChildren)(5)).getResult()
  await (await DBOS.forkWorkflow(first.workflowID, 2)).getResult()

  await (await DBOS.startWorkflow(longRunningSteps)(STEPS_IN_LONG_WORKFLOW)).getResult()
  await (await DBOS.startWorkflow(parentWithChildren)(CHILDREN_IN_FAN_OUT)).getResult()
  await (await DBOS.startWorkflow(parentWithChildren, { queueName: 'ts-bulk' })(3)).getResult()

  await (await DBOS.startWorkflow(largePayload)('x'.repeat(LARGE_PAYLOAD_BYTES))).getResult()
  const invoice = {
    number: 'INV-1001',
    issued: new Date('2026-11-01T12:30:00Z'),
    tags: new Set(['rush', 'export']),
    amounts: new Map([['net', 19.99]]),
  }
  await (await DBOS.startWorkflow(richPayload)(invoice)).getResult()

  const cancelled = await DBOS.startWorkflow(sleepsForADay)()
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await DBOS.cancelWorkflow(cancelled.workflowID)

  const waiting = await DBOS.startWorkflow(waitsForMessage)('approval')
  await DBOS.startWorkflow(sleepsForADay)()
  await DBOS.send(waiting.workflowID, 'unread note', 'ignored-topic')
  await DBOS.startWorkflow(waitsForMessage)('never-sent')

  await DBOS.createSchedule({
    scheduleName: 'billing-nightly-report',
    workflowFn: nightlyReport,
    schedule: '0 3 * * *',
    context: { audience: 'ops' },
  })

  const client = await DBOSClient.create({ systemDatabaseUrl: URL })
  await client.enqueue(
    { workflowName: 'process_order', queueName: 'unserved', appVersion: UNSUPPORTED_VERSION },
    50,
  )
  await client.enqueue(
    { workflowName: 'process_order', queueName: 'ts-orders', delaySeconds: 86400 },
    51,
  )
  await client.destroy()
  console.log('seeded', APP_NAME)
  process.exit(0)
}

async function serve() {
  await DBOS.launch()
  await register()
  console.log('serving', APP_NAME)
  await new Promise(() => setInterval(() => {}, 3600000))
}

const modes = {
  'seed-crash-start': seedCrashStart,
  'seed-crash-recover': seedCrashRecover,
  seed,
  serve,
}
if (!modes[MODE]) throw new Error(`unknown mode ${MODE}`)
await modes[MODE]()

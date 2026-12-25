import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Principal } from '../auth/gate'
import { createSignInGuard } from '../auth/signInGuard'
import type { ConnectionDeps } from '../connections/endpoints'
import type { BulkTarget } from '../dbos/read'
import {
  type BulkScopeView,
  type BulkSeams,
  bulkRunEndpoint,
  bulkScopeEndpoint,
  bulkStartEndpoint,
  bulkStopEndpoint,
} from './bulk'
import { BulkRegistry, type BulkRunView, ConfirmationStore } from './bulkRuns'
import type { BulkItemResult } from './client'
import { ClientDeadlineError } from './errors'

const asked = vi.hoisted(() => ({ principal: null as Principal | null }))

vi.mock('../auth/gate', async (original) => ({
  ...(await original<typeof import('../auth/gate')>()),
  principalFor: async () => asked.principal,
}))

type Row = {
  id: string
  action: string
  outcome: string
  message: string | null
  parentId: string | null
  targetIds: string[]
  parameters: Record<string, unknown>
  actor: string
  role: string
}

type World = {
  rows: Row[]
  failAudit: (row: Row) => boolean
  holdAudit: (row: Row) => Promise<void>
  deadlineIdle: boolean
  workflows: Map<string, { status: string; parentStatus: string | null }>
  failIds: Map<string, Error>
  performed: string[][]
  applied: string[]
  schemaVersion: number
  filterIds: string[]
  filterOverCap: boolean
  beforeBatch: (batch: readonly string[]) => Promise<void>
  deadlineAfter: number | null
  seenAtFirstPerform: Row[] | null
}

const operator: Principal = { userId: '2', username: 'otto', role: 'operator', csrfToken: null }
const admin: Principal = { userId: '1', username: 'ada', role: 'admin', csrfToken: null }
const viewer: Principal = { userId: '3', username: 'vera', role: 'viewer', csrfToken: null }

let world: World
let seams: BulkSeams

function rowOf(values: unknown[], id: string): Row {
  return {
    id,
    actor: String(values[0]),
    role: String(values[2]),
    action: String(values[3]),
    targetIds: values[6] as string[],
    parameters: JSON.parse(String(values[7])) as Record<string, unknown>,
    outcome: String(values[8]),
    message: values[9] as string | null,
    parentId: values[10] === null ? null : String(values[10]),
  }
}

function fakePool() {
  const run = async (text: string, values: unknown[] = []) => {
    if (!text.includes('INSERT INTO audit_log')) {
      return { rows: [] }
    }
    const row = rowOf(values, String(world.rows.length + 1))
    await world.holdAudit(row)
    if (world.failAudit(row)) {
      throw new Error('the store refused the audit entry')
    }
    world.rows.push(row)
    return { rows: [{ id: row.id }] }
  }
  return {
    query: run,
    connect: async () => ({ query: run, release: () => undefined }),
  }
}

function deps(bulkCap = 10_000): ConnectionDeps {
  return {
    pool: fakePool(),
    authMode: 'local',
    sessionIdleTimeoutHours: 8,
    sessionMaxHours: 168,
    absentUserHash: '',
    signInGuard: createSignInGuard(),
    allowedHosts: [],
    oidc: undefined,
    encryptionKey: Buffer.alloc(32, 1),
    statementTimeoutMs: 10_000,
    actionTimeoutMs: 30_000,
    poolSize: 2,
    pollListSeconds: 5,
    pollOverviewSeconds: 30,
    indexRecheckSeconds: 300,
    sortCap: 10_000,
    bulkCap,
  } as unknown as ConnectionDeps
}

function seed(count: number, status: string, prefix = 'wf'): string[] {
  const ids = Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(4, '0')}`)
  for (const id of ids) {
    world.workflows.set(id, { status, parentStatus: null })
  }
  return ids
}

function targetsOf(ids: readonly string[]): BulkTarget[] {
  const found: BulkTarget[] = []
  for (const id of ids) {
    const workflow = world.workflows.get(id)
    if (workflow !== undefined) {
      found.push({ id, status: workflow.status, parentStatus: workflow.parentStatus })
    }
  }
  return found
}

function post(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function scope(
  action: string,
  selection: unknown,
  cap = 10_000,
): Promise<{ status: number; body: BulkScopeView & { error?: string; message?: string } }> {
  const response = await bulkScopeEndpoint(
    deps(cap),
    post(`/api/bulk-actions/${action}/scope`, { selection }),
    action,
    seams,
  )
  return { status: response.status, body: await response.json() }
}

async function start(action: string, body: Record<string, unknown>, cap = 10_000) {
  const response = await bulkStartEndpoint(
    deps(cap),
    post(`/api/bulk-actions/${action}/start`, body),
    action,
    seams,
  )
  const parsed = (await response.json()) as {
    run?: BulkRunView
    error?: string
    message?: string
    runId?: string
  }
  return { status: response.status, body: parsed }
}

async function finished(id: string): Promise<BulkRunView> {
  const run = seams.registry.get(id)
  if (run === undefined) {
    throw new Error('the run is not registered')
  }
  await run.done
  const response = await bulkRunEndpoint(
    deps(),
    new Request(`http://localhost/api/bulk-actions/run?id=${id}`),
    seams,
  )
  return ((await response.json()) as { run: BulkRunView }).run
}

async function confirmed(action: 'cancel' | 'resume' | 'delete', ids: string[]) {
  const confirmation = await scope(action, { kind: 'ids', ids })
  expect(confirmation.status).toBe(200)
  return confirmation.body
}

beforeEach(() => {
  asked.principal = operator
  world = {
    rows: [],
    failAudit: () => false,
    holdAudit: async () => undefined,
    deadlineIdle: false,
    workflows: new Map(),
    failIds: new Map(),
    performed: [],
    applied: [],
    schemaVersion: 132,
    filterIds: [],
    filterOverCap: false,
    beforeBatch: async () => undefined,
    deadlineAfter: null,
    seenAtFirstPerform: null,
  }
  let counter = 0
  seams = {
    target: async () => ({
      state: 'ready',
      connection: 'solo',
      connectionId: '7',
      readUrl: 'postgres://read',
      writeUrl: 'postgres://write',
    }),
    readTargets: async (_url, ids) => ({
      schemaVersion: world.schemaVersion,
      targets: targetsOf(ids),
    }),
    resolveFilter: async () => {
      const matches = { schemaVersion: world.schemaVersion }
      if (world.filterOverCap) {
        return { ...matches, targets: [], overCap: true, window: null }
      }
      return {
        ...matches,
        targets: targetsOf(world.filterIds),
        overCap: false,
        window: {
          fromMs: 1,
          toMs: 2,
          bounded: false,
          limitedBy: [],
          searchBounded: false,
          scanRows: 250_000,
          scanCut: false,
          scanSince: null,
        },
      }
    },
    perform: async (_url, request, _settings, report) => {
      world.seenAtFirstPerform ??= [...world.rows]
      world.performed.push([...request.workflowIds])
      await world.beforeBatch(request.workflowIds)
      let reported = 0
      for (const id of request.workflowIds) {
        if (request.shouldStop()) {
          return
        }
        if (world.deadlineAfter !== null && reported >= world.deadlineAfter) {
          throw new ClientDeadlineError(30_000, world.deadlineIdle ? null : id)
        }
        const skip = (await request.verify([id]))[0] ?? null
        if (skip !== null) {
          reported += 1
          report(id, { kind: 'skipped', reason: skip })
          continue
        }
        let result: BulkItemResult = { kind: 'done' }
        if (world.failIds.has(id)) {
          result = { kind: 'failed', error: world.failIds.get(id) }
        } else if (request.action === 'delete') {
          world.workflows.delete(id)
          world.applied.push(id)
        } else {
          const workflow = world.workflows.get(id)
          if (workflow !== undefined) {
            workflow.status = request.action === 'cancel' ? 'CANCELLED' : 'ENQUEUED'
          }
          world.applied.push(id)
        }
        reported += 1
        if (!report(id, result)) {
          return
        }
      }
    },
    registry: new BulkRegistry(),
    confirmations: new ConfirmationStore(),
    batchSize: 100,
    now: () => 1_000_000,
    newId: () => `id-${++counter}`,
    launch: (work) => {
      void work()
    },
  }
})

describe('the exact count a bulk confirmation shows', () => {
  it('counts only the workflows the action applies to and says how many are skipped, with reasons', async () => {
    const pending = seed(3, 'PENDING', 'a')
    const done = seed(2, 'SUCCESS', 'b')
    const confirmation = await confirmed('cancel', [...pending, ...done])
    expect(confirmation).toMatchObject({
      selected: 5,
      applicable: 3,
      skipped: 2,
      typedCountRequired: true,
    })
    expect(confirmation.skippedReasons).toEqual([
      {
        reason:
          'Cancel applies to pending, enqueued, delayed or suspended workflows; this one is SUCCESS.',
        count: 2,
      },
    ])
    expect(confirmation.skippedPreview.map((item) => item.id)).toEqual(['b-0000', 'b-0001'])
  })

  it('does not ask for a typed count on resume, and refuses when nothing applies', async () => {
    const stopped = seed(2, 'CANCELLED', 'r')
    expect((await confirmed('resume', stopped)).typedCountRequired).toBe(false)
    const finished = seed(2, 'SUCCESS', 'f')
    const refused = await scope('resume', { kind: 'ids', ids: finished })
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('not_applicable')
    expect(world.rows.at(-1)).toMatchObject({ action: 'bulk-resume', outcome: 'refused' })
  })

  it('does not delete what is unfinished or whose parent is unfinished', async () => {
    const finished = seed(2, 'SUCCESS', 'd')
    const running = seed(1, 'PENDING', 'p')
    const child = seed(1, 'SUCCESS', 'c')
    const childRow = world.workflows.get('c-0000')
    if (childRow !== undefined) {
      childRow.parentStatus = 'PENDING'
    }
    asked.principal = admin
    const confirmation = await confirmed('delete', [...finished, ...running, ...child])
    expect(confirmation.applicable).toBe(2)
    expect(confirmation.skippedReasons.map((entry) => entry.reason).sort()).toEqual([
      'Delete applies to finished workflows; this one is PENDING.',
      'Its parent workflow is PENDING, so it may still wait for the result of this one.',
    ])
  })
})

describe('the cap on one bulk action', () => {
  it('refuses a selection of ids larger than the configured cap and never truncates it', async () => {
    const ids = seed(6, 'PENDING')
    const refused = await scope('cancel', { kind: 'ids', ids }, 5)
    expect(refused.status).toBe(422)
    expect(refused.body.error).toBe('too_many')
    expect(refused.body.message).toMatch(/6 workflows are selected.*limit of 5.*narrow the filter/)
    expect(world.performed).toEqual([])
    expect(world.rows.at(-1)).toMatchObject({ action: 'bulk-cancel', outcome: 'refused' })
    expect((await scope('cancel', { kind: 'ids', ids: ids.slice(0, 5) }, 5)).status).toBe(200)
  })

  it('refuses a filter that matches more than the cap, and says so in words', async () => {
    world.filterOverCap = true
    const refused = await scope('cancel', { kind: 'filter', query: 'status=PENDING' }, 5)
    expect(refused.status).toBe(422)
    expect(refused.body.message).toMatch(/More than 5 workflows are selected.*narrow the filter/)
  })

  it('refuses a selection that grew past the cap between confirmation and start', async () => {
    world.filterIds = seed(3, 'PENDING')
    const confirmation = await scope('cancel', { kind: 'filter', query: 'status=PENDING' }, 3)
    expect(confirmation.status).toBe(200)
    world.filterOverCap = true
    const refused = await start('cancel', { token: confirmation.body.token, typedCount: 3 }, 3)
    expect(refused.status).toBe(422)
    expect(world.performed).toEqual([])
    expect(world.rows.at(-1)).toMatchObject({ action: 'bulk-cancel', outcome: 'refused' })
  })
})

describe('the typed count of a destructive bulk action', () => {
  it.each(['cancel', 'delete'] as const)(
    'is required for bulk %s and a wrong number starts nothing',
    async (action) => {
      asked.principal = admin
      const ids = seed(3, action === 'cancel' ? 'PENDING' : 'SUCCESS')
      const confirmation = await confirmed(action, ids)
      for (const typedCount of [undefined, 2, 4]) {
        const refused = await start(action, { token: confirmation.token, typedCount })
        expect(refused.status).toBe(400)
        expect(refused.body.message).toMatch(
          /needs the number of affected workflows typed exactly: 3/,
        )
      }
      expect(world.performed).toEqual([])
      expect(world.rows.every((row) => row.outcome === 'refused')).toBe(true)
      const started = await start(action, { token: confirmation.token, typedCount: 3 })
      expect(started.status).toBe(202)
    },
  )

  it('is not required for resume', async () => {
    const confirmation = await confirmed('resume', seed(2, 'CANCELLED'))
    const started = await start('resume', { token: confirmation.token })
    expect(started.status).toBe(202)
    const run = await finished(started.body.run?.id as string)
    expect(run).toMatchObject({ state: 'completed', succeeded: 2, failed: 0 })
  })
})

describe('roles, enforced again inside the route', () => {
  it('refuses an operator bulk delete, and a viewer every action, each with an audit entry', async () => {
    const ids = seed(2, 'SUCCESS')
    const asOperator = await scope('delete', { kind: 'ids', ids })
    expect(asOperator.status).toBe(403)
    expect(asOperator.body.error).toBe('forbidden')
    expect(world.rows.at(-1)).toMatchObject({
      action: 'bulk-delete',
      outcome: 'refused',
      actor: 'otto',
    })
    asked.principal = viewer
    for (const action of ['cancel', 'resume'] as const) {
      expect((await scope(action, { kind: 'ids', ids })).status).toBe(403)
      expect((await start(action, { token: 'x' })).status).toBe(403)
    }
    expect(world.rows.filter((row) => row.outcome === 'refused')).toHaveLength(5)
    expect(world.performed).toEqual([])
  })
})

describe('a run in batches', () => {
  it('writes one summary before the client runs and one detail entry per workflow id', async () => {
    const ids = seed(250, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    const started = await start('cancel', { token: confirmation.token, typedCount: 250 })
    expect(started.status).toBe(202)
    const run = await finished(started.body.run?.id as string)
    expect(run).toMatchObject({
      state: 'completed',
      total: 250,
      succeeded: 250,
      failed: 0,
      remaining: 0,
      batchSize: 100,
    })
    expect(world.performed.map((batch) => batch.length)).toEqual([100, 100, 50])
    expect(world.seenAtFirstPerform?.map((row) => row.outcome)).toEqual(['attempted'])
    const summaries = world.rows.filter(
      (row) => row.action === 'bulk-cancel' && row.outcome === 'attempted',
    )
    expect(summaries).toHaveLength(1)
    const summary = summaries[0]
    expect(summary).toMatchObject({ action: 'bulk-cancel', outcome: 'attempted' })
    expect(summary?.parameters).toMatchObject({ selected: 250, applicable: 250, typedCount: 250 })
    const details = world.rows.filter((row) => row.parentId !== null)
    expect(details).toHaveLength(250)
    expect(world.rows).toHaveLength(252)
    expect(details.every((row) => row.parentId === summary?.id && row.action === 'cancel')).toBe(
      true,
    )
    expect(details.every((row) => row.outcome === 'succeeded')).toBe(true)
    expect(new Set(details.map((row) => row.targetIds[0]))).toEqual(new Set(ids))
    expect([...world.workflows.values()].every((workflow) => workflow.status === 'CANCELLED')).toBe(
      true,
    )
  })

  it('lists skipped workflows after the run, as skipped and not as failures', async () => {
    const pending = seed(2, 'PENDING', 'a')
    const done = seed(3, 'SUCCESS', 'b')
    const confirmation = await confirmed('cancel', [...pending, ...done])
    const started = await start('cancel', { token: confirmation.token, typedCount: 2 })
    const run = await finished(started.body.run?.id as string)
    expect(run).toMatchObject({ succeeded: 2, failed: 0, skipped: 3, selected: 5, total: 2 })
    expect(run.skippedItems.map((item) => item.id)).toEqual(['b-0000', 'b-0001', 'b-0002'])
    expect(run.failures).toEqual([])
    const skippedRows = world.rows.filter((row) => row.outcome === 'skipped')
    expect(skippedRows.map((row) => row.targetIds[0])).toEqual(['b-0000', 'b-0001', 'b-0002'])
    expect(world.rows).toHaveLength(1 + 5 + 1)
  })

  it('reports forced failures with their reasons and keeps going', async () => {
    const ids = seed(120, 'PENDING')
    const known = Object.assign(new Error('Workflow wf-0003 is held by another executor'), {
      name: 'DBOSError',
    })
    const unknown = new Error('connect ECONNREFUSED postgres://user:hunter2@db:5432')
    world.failIds = new Map([
      [ids[3] as string, known],
      [ids[110] as string, unknown],
    ])
    const confirmation = await confirmed('cancel', ids)
    const started = await start('cancel', { token: confirmation.token, typedCount: 120 })
    const run = await finished(started.body.run?.id as string)
    expect(run).toMatchObject({ state: 'completed', succeeded: 118, failed: 2, remaining: 0 })
    expect(run.failures).toEqual([
      { id: ids[3], reason: 'Workflow wf-0003 is held by another executor' },
      { id: ids[110], reason: 'unexpected failure (Error)' },
    ])
    expect(JSON.stringify(world.rows)).not.toContain('hunter2')
    const failedRows = world.rows.filter((row) => row.outcome === 'failed' && row.parentId !== null)
    expect(failedRows.map((row) => row.targetIds[0])).toEqual([ids[3], ids[110]])
    expect(world.rows.filter((row) => row.outcome === 'succeeded')).toHaveLength(118)
  })

  it('stops before the next call when canceled midway and reports the rest as not run', async () => {
    const ids = seed(250, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered: () => void = () => undefined
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve
    })
    world.beforeBatch = async (batch) => {
      if (batch[0] === ids[100]) {
        entered()
        await gate
      }
    }
    const started = await start('cancel', { token: confirmation.token, typedCount: 250 })
    const runId = started.body.run?.id as string
    await inFlight
    const during = await bulkRunEndpoint(
      deps(),
      new Request(`http://localhost/api/bulk-actions/run?id=${runId}`),
      seams,
    )
    const midway = ((await during.json()) as { run: BulkRunView }).run
    expect(midway).toMatchObject({ state: 'running', succeeded: 100, remaining: 150 })
    expect(midway.inFlight).toEqual(ids.slice(100, 200))
    const stop = await bulkStopEndpoint(
      deps(),
      post('/api/bulk-actions/run/stop', { id: runId }),
      seams,
    )
    expect(stop.status).toBe(200)
    release()
    const run = await finished(runId)
    expect(run).toMatchObject({ state: 'canceled', succeeded: 100, failed: 0, remaining: 150 })
    expect(run.inFlight).toEqual([])
    expect(world.performed).toHaveLength(2)
    const rest = world.rows.filter((row) => row.outcome === 'skipped')
    expect(rest.map((row) => row.targetIds[0])).toEqual(ids.slice(100))
    expect(rest[0]?.message).toMatch(/stopped by otto before this workflow was attempted/)
    expect(world.rows.filter((row) => row.parentId !== null)).toHaveLength(250)
    expect(
      world.rows.some((row) => row.action === 'bulk-stop' && row.outcome === 'succeeded'),
    ).toBe(true)
    expect(world.workflows.get(ids[100] as string)?.status).toBe('PENDING')
  })

  it('reports the in-flight ids as unknown when the database stops answering, and stops', async () => {
    const ids = seed(10, 'PENDING')
    world.deadlineAfter = 4
    const confirmation = await confirmed('cancel', ids)
    const started = await start('cancel', { token: confirmation.token, typedCount: 10 })
    const run = await finished(started.body.run?.id as string)
    expect(run).toMatchObject({
      state: 'stopped',
      succeeded: 4,
      failed: 0,
      unknown: 1,
      remaining: 5,
    })
    expect(run.unknownItems.map((item) => item.id)).toEqual([ids[4]])
    expect(run.message).toMatch(
      /did not answer within 30 seconds.*outcome of wf-0004 is unknown.*not attempted/,
    )
    const unknown = world.rows.filter((row) => row.outcome === 'attempted' && row.parentId !== null)
    expect(unknown.map((row) => row.targetIds[0])).toEqual([ids[4]])
    const notRun = world.rows.filter((row) => row.outcome === 'skipped')
    expect(notRun.map((row) => row.targetIds[0])).toEqual(ids.slice(5))
    expect(world.rows.at(-1)).toMatchObject({
      action: 'bulk-cancel-finished',
      outcome: 'failed',
      parameters: { state: 'stopped', succeeded: 4, unknown: 1, notRun: 5 },
    })
  })
})

describe('acting on the ids selected at confirmation', () => {
  it('skips and reports an id whose state changed between confirmation and its batch', async () => {
    const ids = seed(150, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    const changed = world.workflows.get(ids[7] as string)
    const gone = ids[120] as string
    if (changed !== undefined) {
      changed.status = 'SUCCESS'
    }
    world.workflows.delete(gone)
    const started = await start('cancel', { token: confirmation.token, typedCount: 150 })
    const run = await finished(started.body.run?.id as string)
    expect(run).toMatchObject({ state: 'completed', succeeded: 148, skipped: 2, failed: 0 })
    expect(run.skippedItems).toEqual([
      {
        id: ids[7],
        reason:
          'It was selected at confirmation, but its state changed since: it was PENDING and is now SUCCESS.',
      },
      { id: gone, reason: 'It matched at confirmation but no longer exists in the DBOS database.' },
    ])
    expect(world.applied).not.toContain(ids[7])
    expect(world.rows.filter((row) => row.outcome === 'skipped')).toHaveLength(2)
  })

  it('re-runs the filter at start: an id that no longer matches is skipped and one that newly matches is not acted on', async () => {
    const ids = seed(4, 'PENDING')
    world.filterIds = ids
    const confirmation = await scope('cancel', { kind: 'filter', query: 'status=PENDING' })
    expect(confirmation.body).toMatchObject({ selection: 'filter', selected: 4, applicable: 4 })
    const newcomer = seed(1, 'PENDING', 'new')[0] as string
    world.filterIds = [ids[0] as string, ids[1] as string, ids[2] as string, newcomer]
    const started = await start('cancel', { token: confirmation.body.token, typedCount: 4 })
    const run = await finished(started.body.run?.id as string)
    expect(run).toMatchObject({ state: 'completed', total: 3, succeeded: 3, skipped: 1 })
    expect(run.skippedItems[0]).toMatchObject({ id: ids[3] })
    expect(run.skippedItems[0]?.reason).toMatch(
      /matched the filter at confirmation.*no longer matches/,
    )
    expect(world.performed.flat()).not.toContain(newcomer)
    expect(world.rows.find((row) => row.action === 'bulk-cancel')?.parameters).toMatchObject({
      selection: 'filter',
      filter: 'status=PENDING',
      matchedSince: 1,
      skippedAtStart: 1,
    })
  })

  it('does not accept a confirmation twice, from another person, or for another action', async () => {
    const confirmation = await confirmed('cancel', seed(2, 'PENDING'))
    asked.principal = { ...operator, userId: '9', username: 'olga' }
    expect((await start('cancel', { token: confirmation.token, typedCount: 2 })).body.error).toBe(
      'confirmation_unknown',
    )
    asked.principal = operator
    expect((await start('resume', { token: confirmation.token })).body.error).toBe(
      'confirmation_unknown',
    )
    const first = await start('cancel', { token: confirmation.token, typedCount: 2 })
    expect(first.status).toBe(202)
    await finished(first.body.run?.id as string)
    const again = await start('cancel', { token: confirmation.token, typedCount: 2 })
    expect(again.body.error).toBe('confirmation_unknown')
  })

  it('does not start a second run while one is running', async () => {
    const ids = seed(3, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    const other = await confirmed('cancel', seed(2, 'PENDING', 'o'))
    let release: () => void = () => undefined
    world.beforeBatch = () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
    const first = await start('cancel', { token: confirmation.token, typedCount: 3 })
    const second = await start('cancel', { token: other.token, typedCount: 2 })
    expect(second.status).toBe(409)
    expect(second.body.error).toBe('run_active')
    expect(second.body.runId).toBe(first.body.run?.id)
    release()
    await finished(first.body.run?.id as string)
  })
})

describe('the audit entry before the action', () => {
  it('does not start the action when the attempt cannot be recorded', async () => {
    const ids = seed(3, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    world.failAudit = (row) => row.outcome === 'attempted'
    const failed = await start('cancel', { token: confirmation.token, typedCount: 3 })
    expect(failed.status).toBe(500)
    expect(failed.body.error).toBe('audit_failed')
    expect(failed.body.message).toMatch(
      /was not started because its audit entry could not be written/,
    )
    expect(world.performed).toEqual([])
    expect(seams.registry.active()).toBeUndefined()
    world.failAudit = () => false
    expect((await start('cancel', { token: confirmation.token, typedCount: 3 })).status).toBe(202)
  })

  it('stops the run and says so when a detail entry cannot be written', async () => {
    const ids = seed(250, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    world.failAudit = (row) => row.parentId !== null && row.targetIds[0] === ids[150]
    const started = await start('cancel', { token: confirmation.token, typedCount: 250 })
    const run = await finished(started.body.run?.id as string)
    expect(run.state).toBe('stopped')
    expect(run.message).toMatch(
      /audit entries of this run could not be written, so the run stopped/,
    )
    expect(world.performed).toHaveLength(2)
  })

  it('refuses every action on a DBOS schema older than 126 and records the refusal', async () => {
    world.schemaVersion = 125
    const refused = await scope('cancel', { kind: 'ids', ids: seed(2, 'PENDING') })
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('actions_unsupported_schema')
    expect(refused.body.message).toMatch(/schema 126 or newer; this database is at 125/)
    expect(world.rows.at(-1)).toMatchObject({ action: 'bulk-cancel', outcome: 'refused' })
    expect(world.performed).toEqual([])
  })
})

describe('a run id that the server does not know', () => {
  it('answers 404 with the reason, for a poll and for a stop', async () => {
    const poll = await bulkRunEndpoint(
      deps(),
      new Request('http://localhost/api/bulk-actions/run?id=nope'),
      seams,
    )
    expect(poll.status).toBe(404)
    const body = (await poll.json()) as { error: string; message: string }
    expect(body.error).toBe('run_unknown')
    expect(body.message).toMatch(
      /restarted.*does not survive a restart.*summary entry.*target ids.*without a detail entry has no recorded outcome.*closing entry/,
    )
    const stop = await bulkStopEndpoint(
      deps(),
      post('/api/bulk-actions/run/stop', { id: 'nope' }),
      seams,
    )
    expect(stop.status).toBe(404)
  })

  it('refuses to stop a run that already ended', async () => {
    const confirmation = await confirmed('resume', seed(1, 'CANCELLED'))
    const started = await start('resume', { token: confirmation.token })
    const id = started.body.run?.id as string
    await finished(id)
    const stop = await bulkStopEndpoint(deps(), post('/api/bulk-actions/run/stop', { id }), seams)
    expect(stop.status).toBe(409)
  })
})

describe('the closing entry of a run', () => {
  it('is written when a run finishes, with the counts and the run id', async () => {
    const ids = seed(3, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    const started = await start('cancel', { token: confirmation.token, typedCount: 3 })
    const run = await finished(started.body.run?.id as string)
    const closing = world.rows.filter((row) => row.action === 'bulk-cancel-finished')
    expect(closing).toHaveLength(1)
    expect(closing[0]).toMatchObject({
      outcome: 'succeeded',
      parentId: null,
      parameters: {
        runId: run.id,
        state: 'completed',
        succeeded: 3,
        failed: 0,
        skipped: 0,
        notRun: 0,
      },
    })
    expect(world.rows.at(-1)).toBe(closing[0])
  })

  it('names the person who stopped a run midway', async () => {
    const ids = seed(150, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    world.beforeBatch = async (batch) => {
      if (batch[0] === ids[0]) {
        await gate
      }
    }
    const started = await start('cancel', { token: confirmation.token, typedCount: 150 })
    const runId = started.body.run?.id as string
    await bulkStopEndpoint(deps(), post('/api/bulk-actions/run/stop', { id: runId }), seams)
    release()
    await finished(runId)
    const closing = world.rows.find((row) => row.action === 'bulk-cancel-finished')
    expect(closing).toMatchObject({
      outcome: 'succeeded',
      parameters: { state: 'canceled', notRun: 150 },
    })
    expect(closing?.message).toBe(`Run ${runId} stopped by otto`)
  })

  it('records a stopped run as failed and says why', async () => {
    const ids = seed(250, 'PENDING')
    world.failAudit = (row) => row.parentId !== null && row.targetIds[0] === ids[150]
    const confirmation = await confirmed('cancel', ids)
    const started = await start('cancel', { token: confirmation.token, typedCount: 250 })
    await finished(started.body.run?.id as string)
    const closing = world.rows.find((row) => row.action === 'bulk-cancel-finished')
    expect(closing).toMatchObject({ outcome: 'failed', parameters: { state: 'stopped' } })
    expect(closing?.message).toMatch(
      /stopped on a problem: .*audit entries of this run could not be written/,
    )
  })
})

describe('the summary entry', () => {
  it('lists every workflow the run is to change, so a crash leaves a record of what was meant', async () => {
    const ids = seed(5, 'PENDING')
    seed(2, 'SUCCESS', 'z')
    const confirmation = await confirmed('cancel', [...ids, 'z-0000', 'z-0001'])
    const started = await start('cancel', { token: confirmation.token, typedCount: 5 })
    await finished(started.body.run?.id as string)
    const summary = world.rows.find(
      (row) => row.action === 'bulk-cancel' && row.outcome === 'attempted',
    )
    expect(summary?.targetIds).toEqual(ids)
    expect(summary?.message).toContain(`Run ${started.body.run?.id}`)
  })
})

describe('one confirmation, one run', () => {
  it('starts only one run when the same confirmation is sent twice at once', async () => {
    const confirmation = await confirmed('cancel', seed(3, 'PENDING'))
    const [first, second] = await Promise.all([
      start('cancel', { token: confirmation.token, typedCount: 3 }),
      start('cancel', { token: confirmation.token, typedCount: 3 }),
    ])
    expect([first.status, second.status].sort()).toEqual([202, 409])
    expect([first, second].find((reply) => reply.status === 409)?.body.error).toBe(
      'confirmation_unknown',
    )
    await finished(
      ([first, second].find((reply) => reply.status === 202) as typeof first).body.run
        ?.id as string,
    )
    expect(
      world.rows.filter((row) => row.action === 'bulk-cancel' && row.outcome === 'attempted'),
    ).toHaveLength(1)
  })

  it('keeps at most three confirmations per person', async () => {
    const first = await confirmed('cancel', seed(1, 'PENDING', 'a'))
    asked.principal = { ...operator, userId: '9', username: 'olga' }
    const other = await confirmed('cancel', seed(1, 'PENDING', 'o'))
    asked.principal = operator
    for (const prefix of ['b', 'c', 'd']) {
      await confirmed('cancel', seed(1, 'PENDING', prefix))
    }
    expect((await start('cancel', { token: first.token, typedCount: 1 })).body.error).toBe(
      'confirmation_unknown',
    )
    asked.principal = { ...operator, userId: '9', username: 'olga' }
    expect((await start('cancel', { token: other.token, typedCount: 1 })).status).toBe(202)
  })
})

describe('who can stop a run', () => {
  it('lets the starter and any admin stop it, and refuses another operator, audited', async () => {
    const ids = seed(150, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    world.beforeBatch = () => gate
    const started = await start('cancel', { token: confirmation.token, typedCount: 150 })
    const runId = started.body.run?.id as string
    asked.principal = { ...operator, userId: '9', username: 'olga' }
    const refused = await bulkStopEndpoint(
      deps(),
      post('/api/bulk-actions/run/stop', { id: runId }),
      seams,
    )
    expect(refused.status).toBe(403)
    expect(world.rows.at(-1)).toMatchObject({
      action: 'bulk-stop',
      outcome: 'refused',
      actor: 'olga',
    })
    asked.principal = admin
    expect(
      (await bulkStopEndpoint(deps(), post('/api/bulk-actions/run/stop', { id: runId }), seams))
        .status,
    ).toBe(200)
    release()
    await finished(runId)
  })
})

describe('the cap counts distinct ids', () => {
  it('accepts a list that repeats ids but names no more distinct ones than the cap', async () => {
    const ids = seed(3, 'PENDING')
    const repeated = [...ids, ...ids, ...ids]
    expect((await scope('cancel', { kind: 'ids', ids: repeated }, 3)).body).toMatchObject({
      selected: 3,
      applicable: 3,
    })
  })
})

describe('polling a run', () => {
  it('leaves out the lists when the counts the screen already holds still match', async () => {
    const ids = seed(3, 'PENDING')
    world.failIds = new Map([[ids[1] as string, new Error('boom')]])
    const confirmation = await confirmed('cancel', ids)
    const started = await start('cancel', { token: confirmation.token, typedCount: 3 })
    const id = started.body.run?.id as string
    await finished(id)
    const poll = async (known: string) =>
      (
        (await (
          await bulkRunEndpoint(
            deps(),
            new Request(`http://localhost/api/bulk-actions/run?id=${id}&known=${known}`),
            seams,
          )
        ).json()) as { run: BulkRunView }
      ).run
    expect((await poll('0,0,0')).failures).toHaveLength(1)
    const same = await poll('1,0,0')
    expect(same).toMatchObject({ listsUnchanged: true, failures: [], failed: 1 })
  })
})

describe('a run is not over until its last audit entries are written', () => {
  it('ends in a failed-audit state that says so when the closing entry cannot be written', async () => {
    const ids = seed(3, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    world.failAudit = (row) => row.action === 'bulk-cancel-finished'
    const started = await start('cancel', { token: confirmation.token, typedCount: 3 })
    const run = await finished(started.body.run?.id as string)
    expect(run.state).toBe('audit_failed')
    expect(run.succeeded).toBe(3)
    expect(run.message).toMatch(/closing audit entry of this run could not be written/)
    expect(world.rows.some((row) => row.action === 'bulk-cancel-finished')).toBe(false)
  })

  it('ends in a failed-audit state when the entries of the workflows that did not run cannot be written', async () => {
    const ids = seed(250, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    world.beforeBatch = async (batch) => {
      if (batch[0] === ids[100]) {
        await bulkStopEndpoint(deps(), post('/api/bulk-actions/run/stop', { id: 'id-2' }), seams)
      }
    }
    world.failAudit = (row) => row.outcome === 'skipped' && row.parentId !== null
    const started = await start('cancel', { token: confirmation.token, typedCount: 250 })
    const run = await finished(started.body.run?.id as string)
    expect(run.state).toBe('audit_failed')
    expect(run.message).toMatch(
      /audit entries of the 150 workflows that did not run could not be written/,
    )
  })

  it('keeps the run active, so a second start is refused, until the closing entry exists', async () => {
    const ids = seed(250, 'PENDING')
    const first = await confirmed('cancel', ids)
    const other = await confirmed('cancel', seed(2, 'PENDING', 'o'))
    let releaseBatch: () => void = () => undefined
    const batchGate = new Promise<void>((resolve) => {
      releaseBatch = resolve
    })
    let releaseAudit: () => void = () => undefined
    const auditGate = new Promise<void>((resolve) => {
      releaseAudit = resolve
    })
    world.beforeBatch = async (batch) => {
      if (batch[0] === ids[100]) {
        await batchGate
      }
    }
    world.holdAudit = async (row) => {
      if (row.outcome === 'skipped' && row.parentId !== null && row.targetIds[0] === ids[100]) {
        await auditGate
      }
    }
    const started = await start('cancel', { token: first.token, typedCount: 250 })
    const runId = started.body.run?.id as string
    await bulkStopEndpoint(deps(), post('/api/bulk-actions/run/stop', { id: runId }), seams)
    releaseBatch()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const during = seams.registry.get(runId)
    expect(during?.state).toBe('running')
    const refused = await start('cancel', { token: other.token, typedCount: 2 })
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('run_active')
    expect(world.rows.some((row) => row.action === 'bulk-cancel-finished')).toBe(false)
    releaseAudit()
    const run = await finished(runId)
    expect(run.state).toBe('canceled')
    const closing = world.rows.findIndex((row) => row.action === 'bulk-cancel-finished')
    expect(closing).toBeGreaterThan(-1)
    const retry = await start('cancel', { token: other.token, typedCount: 2 })
    expect(retry.status).toBe(202)
    await finished(retry.body.run?.id as string)
  })
})

describe('a deadline with no call in progress', () => {
  it('records no workflow as unknown, because none was being called', async () => {
    const ids = seed(10, 'PENDING')
    world.deadlineAfter = 4
    world.deadlineIdle = true
    const confirmation = await confirmed('cancel', ids)
    const started = await start('cancel', { token: confirmation.token, typedCount: 10 })
    const run = await finished(started.body.run?.id as string)
    expect(run).toMatchObject({ state: 'stopped', succeeded: 4, unknown: 0, remaining: 6 })
    expect(run.message).toMatch(/no change was in progress.*No workflow is in doubt/)
    expect(
      world.rows.filter((row) => row.outcome === 'attempted' && row.parentId !== null),
    ).toEqual([])
  })
})

describe('a stop that comes after the last call', () => {
  it('is recorded as too late in the closing entry', async () => {
    const ids = seed(3, 'PENDING')
    const confirmation = await confirmed('cancel', ids)
    seams.perform = async (_url, request, _settings, report) => {
      const active = seams.registry.active()
      const stop = await bulkStopEndpoint(
        deps(),
        post('/api/bulk-actions/run/stop', { id: active?.id }),
        seams,
      )
      expect(stop.status).toBe(200)
      for (const id of request.workflowIds) {
        report(id, { kind: 'done' })
      }
    }
    const started = await start('cancel', { token: confirmation.token, typedCount: 3 })
    const runId = started.body.run?.id as string
    const run = await finished(runId)
    expect(run.state).toBe('completed')
    const closing = world.rows.find((row) => row.action === 'bulk-cancel-finished')
    expect(closing?.message).toBe(`Run ${runId} finished; the stop requested by otto came too late`)
  })
})

describe('the shared limit of confirmations', () => {
  it('takes a confirmation from the person who holds the most, so a person with one keeps it', async () => {
    const lone = await confirmed('cancel', seed(1, 'PENDING', 'lone'))
    for (let person = 0; person < 7; person += 1) {
      asked.principal = { ...operator, userId: `${100 + person}`, username: `heavy-${person}` }
      for (let n = 0; n < 3; n += 1) {
        await confirmed('cancel', seed(1, 'PENDING', `h${person}-${n}`))
      }
    }
    asked.principal = operator
    expect((await start('cancel', { token: lone.token, typedCount: 1 })).status).toBe(202)
  })
})

describe('the schema version of a bulk run', () => {
  it('goes to the client, which picks its SDK by it', async () => {
    world.schemaVersion = 142
    const perform = seams.perform
    const versions: number[] = []
    seams.perform = async (url, request, settings, report) => {
      versions.push(settings.schemaVersion)
      return perform(url, request, settings, report)
    }
    const { token } = await confirmed('resume', seed(2, 'CANCELLED'))
    const { body } = await start('resume', { token })
    await finished(body.run?.id as string)
    expect(versions).toEqual([142])
  })

  it('stops the run before the next workflow when the database moves to another version', async () => {
    const ids = seed(3, 'CANCELLED')
    const { token } = await confirmed('resume', ids)
    world.schemaVersion = 136
    const { body } = await start('resume', { token })
    const run = await finished(body.run?.id as string)
    expect(world.applied).toEqual([])
    expect(run).toMatchObject({ state: 'stopped', succeeded: 0 })
    expect(run.message).toContain('confirmed at DBOS schema 132, and the database is now at 136')
  })
})

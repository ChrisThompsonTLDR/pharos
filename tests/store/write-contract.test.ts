import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { actionsSupported, firstActionSchema } from '../../src/server/actions/availability'
import { clientWindows } from '../../src/server/actions/clientVersions'
import { closeReadPools } from '../../src/server/dbos/session'
import { contractReadFor, type DbosDatabase, type TestRole } from './dbos'
import { createRealDbosDatabase, declaredSchemaVersions } from './dbos-schema'
import {
  assertEveryActionCalled,
  recordActions,
  type WriteAction,
  writeActions,
} from './write-contract-actions'

const limits = { deadlineMs: 60_000, statementTimeoutMs: 30_000 }
const created = 1_800_000_000_000

// The migrations that added the columns the clients write.
const archivePendingSince = 134
const resultWaitersSince = 136
const durableObjectsSince = 137

type Outcome = { ok: true } | { ok: false; code: string }

function codeOf(error: unknown): string {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === 'object' && 'code' in current) {
      const code = (current as { code: unknown }).code
      if (typeof code === 'string' || typeof code === 'number') {
        return String(code)
      }
    }
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined
  }
  return `no code: ${error instanceof Error ? error.message : String(error)}`
}

async function attempt(action: () => Promise<unknown>): Promise<Outcome> {
  try {
    await action()
    return { ok: true }
  } catch (error) {
    return { ok: false, code: codeOf(error) }
  }
}

type Rows = Record<string, string | null>

async function row(db: DbosDatabase, id: string): Promise<Rows | undefined> {
  const found = await db.admin((c) =>
    c.query<Rows>(
      'SELECT workflow_uuid, status, forked_from, serialization, queue_name FROM dbos.workflow_status WHERE workflow_uuid = $1',
      [id],
    ),
  )
  return found.rows[0]
}

async function count(db: DbosDatabase, table: string, column: string, id: string) {
  const found = await db.admin((c) =>
    c.query<{ n: number }>(`SELECT count(*)::int AS n FROM dbos.${table} WHERE ${column} = $1`, [
      id,
    ]),
  )
  return found.rows[0]?.n
}

async function seedWorkflow(
  db: DbosDatabase,
  id: string,
  status: string,
  steps: number,
): Promise<void> {
  await db.admin(async (c) => {
    await c.query(
      `INSERT INTO dbos.workflow_status
         (workflow_uuid, status, name, created_at, updated_at, application_name, application_version,
          serialization, executor_id)
       VALUES ($1, $2, 'contract_flow', $3, $3, 'contract', 'v1', 'portable_json', 'exec-1')`,
      [id, status, created],
    )
    await c.query('INSERT INTO dbos.workflow_input (workflow_uuid, inputs) VALUES ($1, $2)', [
      id,
      '{"positionalArgs":[]}',
    ])
    for (let n = 0; n < steps; n += 1) {
      await c.query(
        `INSERT INTO dbos.operation_outputs
           (workflow_uuid, function_id, function_name, output, started_at_epoch_ms, completed_at_epoch_ms, serialization)
         VALUES ($1, $2, $3, '"x"', $4, $4, 'portable_json')`,
        [id, n, `step_${n}`, created + n],
      )
    }
  })
}

const superjson = '{"json":{"audience":"ops"},"__dbos_serializer":"superjson"}'

async function seedExtras(db: DbosDatabase, id: string, seed: WriteAction['seed']): Promise<void> {
  await db.admin(async (c) => {
    if (seed.queue === true) {
      await c.query('INSERT INTO dbos.queues (name) VALUES ($1)', [`${id}-q`])
    }
    if (seed.schedule !== undefined) {
      await c.query(
        `INSERT INTO dbos.workflow_schedules
           (schedule_id, schedule_name, workflow_name, workflow_class_name, schedule, status, context, application_name)
         VALUES ($1, $1, 'contract_flow', '', '0 3 * * *', $2, $3, 'contract')`,
        [`${id}-s`, seed.schedule, superjson],
      )
    }
  })
}

async function allowApplication(db: DbosDatabase): Promise<void> {
  await db.admin((c) =>
    c.query(
      "INSERT INTO dbos.application_versions (version_id, version_name, application_name) VALUES ('v1', 'v1', 'contract')",
    ),
  )
}

type Schedule = {
  status: string
  schedule: string
  workflow_name: string
  application_name: string
}

async function scheduleRow(db: DbosDatabase, id: string): Promise<Schedule | undefined> {
  const found = await db.admin((c) =>
    c.query<Schedule>(
      'SELECT status, schedule, workflow_name, application_name FROM dbos.workflow_schedules WHERE schedule_name = $1',
      [`${id}-s`],
    ),
  )
  return found.rows[0]
}

async function queueRows(db: DbosDatabase, id: string) {
  const found = await db.admin((c) =>
    c.query<{ concurrency: number | null }>('SELECT concurrency FROM dbos.queues WHERE name = $1', [
      `${id}-q`,
    ]),
  )
  return found.rows
}

const verified: Record<string, (db: DbosDatabase, id: string) => Promise<void>> = {
  registerQueue: async (db, id) => {
    expect(await queueRows(db, id)).toEqual([{ concurrency: 3 }])
  },
  deleteQueue: async (db, id) => {
    expect(await queueRows(db, id)).toEqual([])
  },
  createSchedule: async (db, id) => {
    expect(await scheduleRow(db, id)).toEqual({
      status: 'ACTIVE',
      schedule: '0 3 * * *',
      workflow_name: 'contract_flow',
      application_name: 'contract',
    })
  },
  pauseSchedule: async (db, id) => {
    expect((await scheduleRow(db, id))?.status).toBe('PAUSED')
  },
  resumeSchedule: async (db, id) => {
    expect((await scheduleRow(db, id))?.status).toBe('ACTIVE')
  },
  deleteSchedule: async (db, id) => {
    expect(await scheduleRow(db, id)).toBeUndefined()
  },
  updateSchedule: async (db, id) => {
    expect((await scheduleRow(db, id))?.schedule).toBe('0 4 * * *')
  },
  triggerSchedule: async (db, id) => {
    const runs = await db.admin((c) =>
      c.query<{ workflow_uuid: string; name: string }>(
        'SELECT workflow_uuid, name FROM dbos.workflow_status WHERE schedule_name = $1',
        [`${id}-s`],
      ),
    )
    expect(runs.rows).toHaveLength(1)
    expect(runs.rows[0]?.name).toBe('contract_flow')
    expect(runs.rows[0]?.workflow_uuid.startsWith(`sched-${id}-s-trigger-`)).toBe(true)
  },
  backfillSchedule: async (db, id) => {
    const runs = await db.admin((c) =>
      c.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM dbos.workflow_status WHERE schedule_name = $1',
        [`${id}-s`],
      ),
    )
    expect(runs.rows[0]?.n).toBe(3)
  },
  cancel: async (db, id) => {
    expect((await row(db, id))?.status).toBe('CANCELLED')
  },
  bulkCancel: async (db, id) => {
    expect((await row(db, id))?.status).toBe('CANCELLED')
  },
  bulkResume: async (db, id) => {
    expect((await row(db, id))?.status).not.toBe('CANCELLED')
  },
  bulkDelete: async (db, id) => {
    expect(await row(db, id)).toBeUndefined()
    expect(await count(db, 'operation_outputs', 'workflow_uuid', id)).toBe(0)
  },
  resume: async (db, id) => {
    expect((await row(db, id))?.status).not.toBe('CANCELLED')
  },
  rewind: async (db, id) => {
    expect((await row(db, id))?.status).not.toBe('SUCCESS')
  },
  fork: async (db, id) => {
    expect(await row(db, `${id}-forked`)).toMatchObject({ forked_from: id })
    expect(await count(db, 'operation_outputs', 'workflow_uuid', `${id}-forked`)).toBe(1)
  },
  delete: async (db, id) => {
    expect(await row(db, id)).toBeUndefined()
    expect(await count(db, 'operation_outputs', 'workflow_uuid', id)).toBe(0)
  },
  enqueue: async (db, id) => {
    expect(await row(db, `${id}-enqueued`)).toMatchObject({
      status: 'ENQUEUED',
      queue_name: 'contract-queue',
      serialization: 'portable_json',
    })
  },
  send: async (db, id) => {
    const sent = await db.admin((c) =>
      c.query<{ topic: string; message: string; serialization: string | null }>(
        'SELECT topic, message, serialization FROM dbos.notifications WHERE destination_uuid = $1',
        [id],
      ),
    )
    expect(sent.rows).toEqual([
      { topic: 'contract', message: '{"hello":"world"}', serialization: 'portable_json' },
    ])
  },
}

const actionNames = Object.keys(writeActions)
const refusedBelow126 = ['cancel', 'resume', 'rewind', 'send', 'bulkCancel', 'bulkResume']

describe.each(declaredSchemaVersions)(
  'the write role measured grant set at DBOS schema version %i',
  (version) => {
    const settings = { ...limits, schemaVersion: version }
    let db: DbosDatabase
    let write: TestRole
    let before: string
    let id: (action: string) => string
    const recorder = recordActions()
    const outcomes = new Map<string, Outcome>()

    beforeAll(async () => {
      db = await createRealDbosDatabase(version)
      write = await db.makeRole('write')
      const p = `w${version}-${Date.now().toString(36)}`
      id = (action) => `${p}-${action}`
      await db.admin((c) => c.query("INSERT INTO dbos.queues (name) VALUES ('contract-queue')"))
      await allowApplication(db)
      for (const [name, action] of Object.entries(writeActions)) {
        await seedWorkflow(db, id(name), action.seed.status, action.seed.steps)
        await seedExtras(db, id(name), action.seed)
      }
      before = await db.fingerprint()
      for (const [name, action] of Object.entries(writeActions)) {
        outcomes.set(
          name,
          await attempt(() => action.run(recorder.api, write.url, id(name), settings)),
        )
      }
    }, 240_000)

    afterAll(async () => {
      await closeReadPools()
      await db?.drop()
    }, 120_000)

    it('ran every action the client exports', () => {
      assertEveryActionCalled(recorder.calls)
    })

    if (version >= firstActionSchema && !actionsSupported(version)) {
      it('refuses every action before a client is created, and changes nothing', async () => {
        for (const name of actionNames) {
          expect(outcomes.get(name), name).toEqual({
            ok: false,
            code: expect.stringContaining(`Actions are off at DBOS schema ${version}`),
          })
        }
        expect(await db.fingerprint()).toBe(before)
      })
      return
    }

    if (version >= firstActionSchema) {
      for (const name of actionNames) {
        it(`${name} succeeds and leaves the rows the action promises`, async () => {
          expect(outcomes.get(name)).toEqual({ ok: true })
          await (verified[name] as (db: DbosDatabase, id: string) => Promise<void>)(db, id(name))
        })
      }
    } else {
      it('refuses cancel, resume, rewind, send and their bulk forms with an undefined column, and leaves their rows', async () => {
        for (const name of refusedBelow126) {
          expect(outcomes.get(name), name).toEqual({ ok: false, code: '42703' })
        }
        expect((await row(db, id('cancel')))?.status).toBe('PENDING')
        expect((await row(db, id('bulkCancel')))?.status).toBe('PENDING')
        expect((await row(db, id('bulkResume')))?.status).toBe('CANCELLED')
        expect((await row(db, id('resume')))?.status).toBe('CANCELLED')
        expect((await row(db, id('rewind')))?.status).toBe('SUCCESS')
        expect(await count(db, 'notifications', 'destination_uuid', id('send'))).toBe(0)
      })

      for (const name of actionNames.filter((n) => !refusedBelow126.includes(n))) {
        it(`${name} still runs through the client, which the app refuses below 126 all the same`, async () => {
          expect(outcomes.get(name), name).toEqual({ ok: true })
          await (verified[name] as (db: DbosDatabase, id: string) => Promise<void>)(db, id(name))
        })
      }
    }

    if (actionsSupported(version) && version >= archivePendingSince) {
      it.each([
        ['resume', 'CANCELLED'],
        ['bulkResume', 'CANCELLED'],
        ['rewind', 'SUCCESS'],
      ])(
        '%s clears archive_pending, so an archiver cannot take the running workflow',
        async (name, status) => {
          const action = writeActions[name] as WriteAction
          const archived = `${id(name)}-archived`
          await seedWorkflow(db, archived, status, 3)
          await db.admin((c) =>
            c.query(
              'UPDATE dbos.workflow_status SET archive_pending = TRUE, completed_at = $2 WHERE workflow_uuid = $1',
              [archived, created],
            ),
          )
          expect(
            await attempt(() => action.run(recorder.api, write.url, archived, settings)),
          ).toEqual({ ok: true })
          const after = await db.admin((c) =>
            c.query(
              'SELECT status, archive_pending, completed_at FROM dbos.workflow_status WHERE workflow_uuid = $1',
              [archived],
            ),
          )
          expect(after.rows).toEqual([
            { status: 'ENQUEUED', archive_pending: null, completed_at: null },
          ])
        },
      )
    }

    if (actionsSupported(version) && version >= resultWaitersSince) {
      it('cancel wakes a workflow suspended on the result of the canceled one', async () => {
        const awaited = `${id('cancel')}-awaited`
        const waiter = `${awaited}-waiter`
        await seedWorkflow(db, awaited, 'PENDING', 0)
        await seedWorkflow(db, waiter, 'SUSPENDED', 0)
        await db.admin(async (c) => {
          await c.query(
            'UPDATE dbos.workflow_status SET result_waiter_ids = $2 WHERE workflow_uuid = $1',
            [awaited, [waiter]],
          )
          await c.query(
            'UPDATE dbos.workflow_status SET suspend_key = $2, delay_until_epoch_ms = $3 WHERE workflow_uuid = $1',
            [waiter, `__dbos_result__:${awaited}`, created * 2],
          )
        })
        await recorder.api.cancelThroughClient(
          write.url,
          { workflowId: awaited, cancelChildren: false },
          settings,
        )
        const after = await db.admin((c) =>
          c.query<{ due: string }>(
            'SELECT delay_until_epoch_ms AS due FROM dbos.workflow_status WHERE workflow_uuid = $1',
            [waiter],
          ),
        )
        expect(Number(after.rows[0]?.due)).toBe(0)
      })
    }

    if (actionsSupported(version) && version >= durableObjectsSince) {
      it('fork and a schedule update keep the durable object they belong to', async () => {
        const original = `${id('fork')}-object`
        await seedWorkflow(db, original, 'SUCCESS', 3)
        await seedExtras(db, original, { status: 'SUCCESS', steps: 0, schedule: 'ACTIVE' })
        await db.admin(async (c) => {
          await c.query(
            "UPDATE dbos.workflow_status SET object_name = 'Cart', object_id = 'c-1' WHERE workflow_uuid = $1",
            [original],
          )
          await c.query(
            "UPDATE dbos.workflow_schedules SET object_name = 'Cart', object_id = 'c-1' WHERE schedule_name = $1",
            [`${original}-s`],
          )
        })
        for (const name of ['fork', 'updateSchedule']) {
          await (writeActions[name] as WriteAction).run(recorder.api, write.url, original, settings)
        }
        const owner = { object_name: 'Cart', object_id: 'c-1' }
        const forked = await db.admin((c) =>
          c.query(
            'SELECT object_name, object_id FROM dbos.workflow_status WHERE workflow_uuid = $1',
            [`${original}-forked`],
          ),
        )
        expect(forked.rows).toEqual([owner])
        const schedule = await db.admin((c) =>
          c.query(
            'SELECT object_name, object_id, schedule FROM dbos.workflow_schedules WHERE schedule_name = $1',
            [`${original}-s`],
          ),
        )
        expect(schedule.rows).toEqual([{ ...owner, schedule: '0 4 * * *' }])
      })
    }

    it('registers a queue once: the same settings again are recognized, different ones are refused and nothing is overwritten', async () => {
      const name = `${id('registered-twice')}`
      const request = { name, parameters: { concurrency: 5 } }
      const first = await recorder.api.registerQueueThroughClient(write.url, request, settings)
      expect(first).toEqual({ existed: false })
      const again = await recorder.api.registerQueueThroughClient(write.url, request, settings)
      expect(again).toEqual({ existed: true })
      const refused = await attempt(() =>
        recorder.api.registerQueueThroughClient(
          write.url,
          { name, parameters: { concurrency: 9 } },
          settings,
        ),
      )
      expect(refused).toMatchObject({ ok: false })
      expect((refused as { code: string }).code).toMatch(/different settings/)
      const stored = await db.admin((c) =>
        c.query<{ concurrency: number }>('SELECT concurrency FROM dbos.queues WHERE name = $1', [
          name,
        ]),
      )
      expect(stored.rows).toEqual([{ concurrency: 5 }])
    })

    it('cannot read the schema version, truncate, or change the schema', async () => {
      const client = new pg.Client({ connectionString: write.url })
      await client.connect()
      try {
        for (const sql of [
          'SELECT version FROM dbos.dbos_migrations',
          'TRUNCATE dbos.workflow_status',
          'TRUNCATE dbos.operation_outputs',
          'DROP TABLE dbos.workflow_status',
          'CREATE TABLE dbos.contract_extra (i int)',
        ]) {
          const code = await client.query(sql).then(
            () => 'allowed',
            (error: { code?: string }) => error.code,
          )
          expect(code, sql).toBe('42501')
        }
        for (const table of contractReadFor(version)) {
          if (table !== 'dbos_migrations') {
            const allowed = await client.query(`SELECT 1 FROM dbos.${table} LIMIT 1`).then(
              () => true,
              () => false,
            )
            expect(allowed, table).toBe(table !== 'external_objects')
          }
        }
      } finally {
        await client.end()
      }
    })
  },
)

describe.each(clientWindows.map((window) => window.max))(
  'a write role missing the key grant of an action fails it with permission denied at schema %i',
  (version) => {
    const settings = { ...limits, schemaVersion: version }
    let db: DbosDatabase
    const recorder = recordActions()

    beforeAll(async () => {
      db = await createRealDbosDatabase(version)
      await db.admin((c) => c.query("INSERT INTO dbos.queues (name) VALUES ('contract-queue')"))
      await allowApplication(db)
    }, 120_000)

    afterAll(async () => {
      await closeReadPools()
      await db?.drop()
    }, 120_000)

    for (const [name, action] of Object.entries(writeActions) as [string, WriteAction][]) {
      it(`${name} without ${action.key.privilege} on ${action.key.table}`, async () => {
        const id = `grant-${name}`
        await seedWorkflow(db, id, action.seed.status, action.seed.steps)
        await seedExtras(db, id, action.seed)
        const role = await db.makeRole('write')
        await db.admin((c) =>
          c.query(`REVOKE ${action.key.privilege} ON dbos.${action.key.table} FROM ${role.name}`),
        )
        expect(await attempt(() => action.run(recorder.api, role.url, id, settings))).toEqual({
          ok: false,
          code: '42501',
        })
        const full = await db.makeRole('write')
        const id2 = `${id}-control`
        await seedWorkflow(db, id2, action.seed.status, action.seed.steps)
        await seedExtras(db, id2, action.seed)
        expect(await attempt(() => action.run(recorder.api, full.url, id2, settings))).toEqual({
          ok: true,
        })
      })
    }
  },
)

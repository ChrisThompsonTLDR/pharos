import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { QueryTimeoutError, UnsupportedSchemaVersionError } from '../../src/server/dbos/errors'
import { gateConnection } from '../../src/server/dbos/gate'
import {
  closeReadPools,
  closeReadPoolsFor,
  defaultStatementTimeoutMs,
  withReadOnlySession,
} from '../../src/server/dbos/session'
import type { Statement } from '../../src/server/dbos/statements'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import { contractReadFor, type DbosDatabase, type TestRole } from './dbos'
import {
  createRealDbosDatabase,
  declaredSchemaVersions,
  recordedSchemaVersion,
} from './dbos-schema'
import { readChecks, smoke } from './read-contract-checks'
import { assertEveryReadCalled, type Ctx, recordReads, runChecks } from './read-contract-context'
import { buildFixture, coreRange, type Fixture, seed } from './read-contract-data'

const settings = { statementTimeoutMs: 10_000, poolSize: 5 }
const everything = { fromMs: 0, toMs: coreRange.toMs * 2 }

type World = {
  db: DbosDatabase
  f: Fixture
  read: TestRole
  write: TestRole
  both: TestRole
  calls: Set<string>
  ctx: Ctx
}

async function build(version: number): Promise<World> {
  const db = await createRealDbosDatabase(version)
  const f = buildFixture(version)
  await db.admin((client) => seed(client, f))
  const write = await db.makeRole('write')
  const both = await db.makeRole('both')
  const read = await db.makeRole('read')
  const { read: recorded, calls } = recordReads()
  return {
    db,
    f,
    read,
    write,
    both,
    calls,
    ctx: {
      read: recorded,
      url: read.url,
      writeUrl: write.url,
      adminUrl: db.adminDatabaseUrl,
      version,
      f,
      settings,
    },
  }
}

async function drop(world: World | undefined): Promise<void> {
  if (world !== undefined) {
    await world.db.drop()
  }
}

function failureOf(results: readonly { key: string; error: unknown }[], key: string): unknown {
  const found = results.find((r) => r.key === key)
  if (found === undefined) {
    throw new Error(`no result for ${key}`)
  }
  return found.error
}

function pgCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined
}

afterAll(async () => {
  await closeReadPools()
})

describe.each(declaredSchemaVersions)('the read module at DBOS schema version %i', (version) => {
  let world: World

  beforeAll(async () => {
    world = await build(version)
  }, 180_000)

  afterAll(async () => {
    await closeReadPools()
    await drop(world)
  }, 120_000)

  it('is a database built by the SDK migrations, recording exactly this version', async () => {
    expect(await recordedSchemaVersion(world.db)).toEqual([version])
    const columns = await world.db.admin((c) =>
      c.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = 'dbos' AND table_name IN ('workflow_status', 'external_objects')`,
      ),
    )
    const has = (table: string, column?: string) =>
      columns.rows.some(
        (r) => r.table_name === table && (column === undefined || r.column_name === column),
      )
    expect(has('workflow_status', 'suspend_key')).toBe(version >= 126)
    expect(has('external_objects')).toBe(version >= 131)
    expect(contractReadFor(version).includes('external_objects')).toBe(version >= 131)
  })

  for (const check of readChecks) {
    it(check.name, () => check.run(world.ctx), 240_000)
  }

  it('called every function the read module exports, so a new read cannot ship untested', () => {
    assertEveryReadCalled(world.calls, version)
  })

  it('refuses a write through the read-only role on every table, and DDL on the schema', async () => {
    const client = new pg.Client({ connectionString: world.read.url })
    await client.connect()
    try {
      for (const table of contractReadFor(version)) {
        const column = await world.db.admin((c) =>
          c.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns
              WHERE table_schema = 'dbos' AND table_name = $1 ORDER BY ordinal_position LIMIT 1`,
            [table],
          ),
        )
        const name = column.rows[0]?.column_name
        expect(name, table).toBeDefined()
        for (const sql of [
          `INSERT INTO dbos.${table} DEFAULT VALUES`,
          `UPDATE dbos.${table} SET ${name} = ${name}`,
          `DELETE FROM dbos.${table} WHERE false`,
          `TRUNCATE dbos.${table}`,
          `DROP TABLE dbos.${table}`,
          `ALTER TABLE dbos.${table} RENAME COLUMN ${name} TO ${name}_x`,
        ]) {
          const error = await client.query(sql).then(
            () => null,
            (failure: unknown) => failure,
          )
          expect(pgCode(error), sql).toBe('42501')
        }
      }
      for (const sql of [
        'CREATE TABLE dbos.contract_extra (i int)',
        'CREATE INDEX contract_extra ON dbos.workflow_status (name)',
        'CREATE FUNCTION dbos.contract_extra() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
      ]) {
        const error = await client.query(sql).then(
          () => null,
          (failure: unknown) => failure,
        )
        expect(pgCode(error), sql).toBe('42501')
      }
    } finally {
      await client.end()
    }
    const definers = await world.db.admin((c) =>
      c.query<{ proname: string }>(
        `SELECT proname FROM pg_proc WHERE pronamespace = 'dbos'::regnamespace AND prosecdef`,
      ),
    )
    expect(definers.rows).toEqual([])
  })

  it('changes nothing in the database when every read runs as a role that could write', async () => {
    const before = await world.db.fingerprint()
    const writer = { ...world.ctx, url: world.both.url }
    const results = await runChecks(
      writer,
      readChecks.filter(
        (check) => check.heavy !== true && check.mutates !== true && check.key !== 'gate',
      ),
    )
    expect(results.filter((r) => r.error !== null)).toEqual([])
    expect(await world.db.fingerprint()).toBe(before)
  }, 240_000)

  it('stops a read at the statement timeout with the message that suggests a narrower range', async () => {
    const locker = new pg.Client({ connectionString: world.db.adminDatabaseUrl })
    await locker.connect()
    const tight = { statementTimeoutMs: 300, poolSize: 5 }
    const r = world.ctx.read
    const url = world.read.url
    const reads: [string, () => Promise<unknown>][] = [
      [
        'the list',
        () => r.listWorkflows(url, { range: everything, after: null, limit: 10 }, tight),
      ],
      [
        'the steps',
        () =>
          r.readWorkflowSteps(
            url,
            { workflowId: world.f.id('ok1'), after: null, withTotals: false },
            tight,
          ),
      ],
      ['the schedules', () => r.listSchedules(url, tight)],
      ['the detail', () => r.readWorkflowDetail(url, world.f.id('ok1'), tight)],
      ['the oldest enqueued', () => r.readOldestEnqueued(url, tight)],
      ['the communication', () => r.readWorkflowCommunication(url, world.f.comm.workflow, tight)],
    ]
    if (version >= 126) {
      reads.push(['the queues', () => r.readEnqueueContext(url, tight)])
    }
    try {
      await locker.query("SET lock_timeout = '10s'")
      await locker.query("SET idle_in_transaction_session_timeout = '20s'")
      await locker.query('BEGIN')
      await locker.query(
        'LOCK TABLE dbos.workflow_status, dbos.workflow_output, dbos.operation_outputs, dbos.workflow_schedules, dbos.queues, dbos.workflow_events, dbos.workflow_events_history, dbos.streams, dbos.notifications IN ACCESS EXCLUSIVE MODE',
      )
      for (const [name, read] of reads) {
        const started = Date.now()
        const failure = await read().then(
          () => null,
          (error: unknown) => error,
        )
        expect(failure, name).toBeInstanceOf(QueryTimeoutError)
        expect((failure as Error).message, name).toMatch(/narrower time range/)
        expect(Date.now() - started, name).toBeLessThan(5_000)
      }
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined)
      await locker.end()
    }
    const page = await r.listWorkflows(url, { range: coreRange, after: null, limit: 3 }, tight)
    expect(page.workflows).toHaveLength(3)
  })

  it('opens every session with the 10 s default statement timeout, or the configured one', async () => {
    expect(defaultStatementTimeoutMs).toBe(10_000)
    const setting = {
      text: "SELECT current_setting('statement_timeout') AS value",
    } as unknown as Statement
    const timeout = (options: { statementTimeoutMs?: number; poolSize: number }) =>
      withReadOnlySession(
        world.read.url,
        async (session) => (await session.rows<{ value: string }>(setting))[0]?.value,
        options,
      )
    expect(await timeout({ poolSize: 1 })).toBe('10s')
    expect(await timeout({ poolSize: 1, statementTimeoutMs: 250 })).toBe('250ms')
    expect(await timeout({ poolSize: 1 })).toBe('10s')
  })

  it('never uses more backends than its pool size, however many sessions ask at once', async () => {
    await closeReadPoolsFor(world.read.url)
    const probe = {
      text: 'SELECT pg_backend_pid() AS pid, (SELECT count(*) FROM generate_series(1, 20000)) AS n',
    } as unknown as Statement
    const sessions = await Promise.all(
      Array.from({ length: 12 }, () =>
        withReadOnlySession(
          world.read.url,
          async (session) => {
            const seen: number[] = []
            for (let i = 0; i < 5; i += 1) {
              const row = (await session.rows<{ pid: number }>(probe))[0]
              seen.push(row?.pid as number)
            }
            return seen
          },
          { poolSize: 5 },
        ),
      ),
    )
    const pids = new Set(sessions.flat())
    expect(pids.size).toBeGreaterThanOrEqual(1)
    expect(pids.size).toBeLessThanOrEqual(5)
  })
})

describe('the expected failures: each broken variant makes the same checks fail', () => {
  let grantWorld: World
  let columnWorld: World

  beforeAll(async () => {
    grantWorld = await build(supportedSchemaVersions.max)
    columnWorld = await build(125)
  }, 240_000)

  afterAll(async () => {
    await closeReadPools()
    await Promise.all([drop(grantWorld), drop(columnWorld)])
  }, 120_000)

  const checks = readChecks.filter(
    (check) => check.key !== 'readIndexCoverage' && check.key !== 'walk',
  )
  const failed = (results: readonly { key: string; error: unknown }[]) =>
    results
      .filter((r) => r.error !== null)
      .map((r) => r.key)
      .sort()

  it('one grant removed (SELECT on operation_outputs): exactly the checks that draw step bars or read steps fail with permission denied', async () => {
    expect(failed(await runChecks(grantWorld.ctx, checks))).toEqual([])
    await grantWorld.db.admin((c) =>
      c.query(`REVOKE SELECT ON dbos.operation_outputs FROM ${grantWorld.read.name}`),
    )
    const results = await runChecks(grantWorld.ctx, checks)
    expect(failed(results)).toEqual(
      [
        'bounded',
        'gate',
        'listWorkflows',
        'readForkContext',
        'readRestartContext',
        'readWorkflowList',
        'readWorkflowSteps',
        'search',
        'sort',
        'tables',
      ].sort(),
    )
    for (const key of [
      'bounded',
      'listWorkflows',
      'search',
      'sort',
      'readWorkflowList',
      'readWorkflowSteps',
      'readRestartContext',
      'readForkContext',
      'tables',
    ]) {
      const error = failureOf(results, key)
      expect(pgCode(error), key).toBe('42501')
      expect((error as Error).message, key).toMatch(/operation_outputs/)
    }
    expect(String(failureOf(results, 'gate'))).toMatch(/operation_outputs/)
    expect(await gateConnection(grantWorld.read.url)).toEqual({
      state: 'ok',
      schemaVersion: supportedSchemaVersions.max,
    })
  })

  it('one column renamed (workflow_status.executor_id): the reads that name it fail with an undefined column', async () => {
    expect(failed(await runChecks(columnWorld.ctx, checks))).toEqual([])
    await columnWorld.db.admin((c) =>
      c.query('ALTER TABLE dbos.workflow_status RENAME COLUMN executor_id TO executor_id_old'),
    )
    const results = await runChecks(columnWorld.ctx, checks)
    // readBulkMatches pages with the list statement, which selects executor_id; readBulkTargets does not.
    const named = [
      'bounded',
      'countWorkflows',
      'listWorkflows',
      'readBulkMatches',
      'readExecutors',
      'readFacets',
      'readUnreadableFields',
      'readWorkflowDetail',
      'readWorkflowList',
      'search',
      'sort',
    ]
    expect(failed(results)).toEqual(named)
    for (const key of named) {
      const error = failureOf(results, key)
      expect(pgCode(error), key).toBe('42703')
      expect((error as Error).message, key).toMatch(/executor_id/)
    }
  })

  it('a schema version outside the window is refused by every read the module exports, below and above it', async () => {
    const names = Object.keys(smoke)
    expect(names.length).toBeGreaterThan(0)
    for (const outside of [supportedSchemaVersions.min - 1, supportedSchemaVersions.max + 1]) {
      await grantWorld.db.setSchemaVersion(outside)
      try {
        for (const name of names) {
          await expect(
            (smoke[name] as (ctx: Ctx) => Promise<unknown>)(grantWorld.ctx),
            `${name} at ${outside}`,
          ).rejects.toBeInstanceOf(UnsupportedSchemaVersionError)
        }
        expect(await gateConnection(grantWorld.read.url)).toMatchObject({
          state: 'unsupported',
          schemaVersion: outside,
        })
      } finally {
        await grantWorld.db.setSchemaVersion(supportedSchemaVersions.max)
      }
    }
  })
})

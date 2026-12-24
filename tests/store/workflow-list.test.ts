import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import {
  PoolBusyError,
  QueryTimeoutError,
  UnsupportedSchemaVersionError,
} from '../../src/server/dbos/errors'
import { gateConnection } from '../../src/server/dbos/gate'
import { allTime } from '../../src/server/dbos/range'
import {
  countCap,
  countWorkflows,
  listWorkflows,
  type ReadSettings,
  readWorkflowList,
  type WorkflowPage,
} from '../../src/server/dbos/read'
import { closeReadPools } from '../../src/server/dbos/session'
import {
  createDbosDatabase,
  type DbosDatabase,
  insertSteps,
  insertWorkflows,
  type NewWorkflow,
} from './dbos'

const settings: ReadSettings = { statementTimeoutMs: 10_000, poolSize: 5 }
const base = 1_800_000_000_000
const everything = { fromMs: 0, toMs: base * 2 }

const created: DbosDatabase[] = []

async function database(version = 132): Promise<DbosDatabase> {
  const made = await createDbosDatabase(version, { workflowTables: true })
  created.push(made)
  return made
}

afterAll(async () => {
  await closeReadPools()
  await Promise.all(created.map((made) => made.drop()))
}, 240_000)

function ids(page: WorkflowPage): string[] {
  return page.workflows.map((w) => w.id)
}

function workflow(id: string, createdAt: number, rest: Partial<NewWorkflow> = {}): NewWorkflow {
  return { id, createdAt, ...rest }
}

describe('the workflow list', () => {
  it('lists newest first inside the range and leaves out what is outside it', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin((c) =>
      insertWorkflows(c, [
        workflow('old', base - 5_000),
        workflow('a', base + 1_000),
        workflow('b', base + 2_000),
        workflow('c', base + 3_000),
        workflow('future', base + 9_000),
      ]),
    )
    const page = await listWorkflows(
      reader.url,
      { range: { fromMs: base, toMs: base + 4_000 }, after: null, limit: 50 },
      settings,
    )
    expect(ids(page)).toEqual(['c', 'b', 'a'])
    expect(page.next).toBeNull()
  })

  it('returns the fields a card shows', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin((c) =>
      insertWorkflows(c, [
        workflow('wf-1', base, {
          status: 'ERROR',
          name: 'billing.charge',
          queue: 'payments',
          version: 'abc123',
          application: 'billing-svc',
          executor: 'exec-9',
          startedAt: base + 10,
          completedAt: base + 4_000,
        }),
        workflow('wf-2', base + 1, { status: 'PENDING', queue: null }),
      ]),
    )
    const page = await listWorkflows(
      reader.url,
      { range: everything, after: null, limit: 50 },
      settings,
    )
    expect(page.workflows).toEqual([
      expect.objectContaining({
        id: 'wf-2',
        status: 'PENDING',
        queue: null,
        completedAt: null,
        startedAt: null,
      }),
      expect.objectContaining({
        id: 'wf-1',
        status: 'ERROR',
        name: 'billing.charge',
        queue: 'payments',
        applicationVersion: 'abc123',
        applicationName: 'billing-svc',
        executorId: 'exec-9',
        createdAt: base,
        startedAt: base + 10,
        completedAt: base + 4_000,
      }),
    ])
  })

  it('pages by creation time and then id, so rows created in the same millisecond are neither repeated nor lost', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    const rows = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id, i) =>
      workflow(id, base + Math.floor(i / 3)),
    )
    await db.admin((c) => insertWorkflows(c, rows))
    const seen: string[] = []
    let after = null as WorkflowPage['next']
    let pages = 0
    do {
      const page = await listWorkflows(reader.url, { range: everything, after, limit: 2 }, settings)
      seen.push(...ids(page))
      after = page.next
      pages += 1
    } while (after !== null)
    expect(seen).toEqual(['g', 'f', 'e', 'd', 'c', 'b', 'a'])
    expect(pages).toBe(4)
  })

  it('never repeats or skips a row when workflows are inserted between pages', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin((c) =>
      insertWorkflows(
        c,
        Array.from({ length: 10 }, (_, i) => workflow(`w${String(i).padStart(2, '0')}`, base + i)),
      ),
    )
    const first = await listWorkflows(
      reader.url,
      { range: everything, after: null, limit: 4 },
      settings,
    )
    expect(ids(first)).toEqual(['w09', 'w08', 'w07', 'w06'])
    await db.admin((c) =>
      insertWorkflows(c, [
        workflow('new-1', base + 50),
        workflow('new-2', base + 51),
        workflow('same-ms-lower-id', base + 6, { name: 'same millisecond as w06, lower id' }),
        workflow('zz-same-ms-higher-id', base + 6),
        workflow('backfilled', base + 2),
      ]),
    )
    const second = await listWorkflows(
      reader.url,
      { range: everything, after: first.next, limit: 4 },
      settings,
    )
    const third = await listWorkflows(
      reader.url,
      { range: everything, after: second.next, limit: 4 },
      settings,
    )
    const later = [...ids(second), ...ids(third)]
    expect(new Set(later).size).toBe(later.length)
    expect(later.filter((id) => first.workflows.some((w) => w.id === id))).toEqual([])
    expect(later).toEqual([
      'same-ms-lower-id',
      'w05',
      'w04',
      'w03',
      'w02',
      'backfilled',
      'w01',
      'w00',
    ])
    expect(later).not.toContain('new-1')
    const refreshed = await listWorkflows(
      reader.url,
      { range: everything, after: null, limit: 4 },
      settings,
    )
    expect(ids(refreshed)).toEqual(['new-2', 'new-1', 'w09', 'w08'])
  })

  it('lists all time, which only the newest-first list may do', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin((c) =>
      insertWorkflows(c, [workflow('ancient', 1_000), workflow('recent', base)]),
    )
    const page = await listWorkflows(
      reader.url,
      { range: allTime, after: null, limit: 50 },
      settings,
    )
    expect(ids(page)).toEqual(['recent', 'ancient'])
    const second = await listWorkflows(
      reader.url,
      { range: allTime, after: { createdAt: base, workflowId: 'recent' }, limit: 50 },
      settings,
    )
    expect(ids(second)).toEqual(['ancient'])
  })

  it.each([0, -1, 201, 1.5])('refuses a page size of %s', async (limit) => {
    const db = await database()
    const reader = await db.makeRole('read')
    await expect(
      listWorkflows(reader.url, { range: everything, after: null, limit }, settings),
    ).rejects.toThrow(/page size/)
  })
})

describe('the step bars of a card', () => {
  it('aggregates a long workflow into at most 24 bars that keep the steps in order', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin(async (c) => {
      await insertWorkflows(c, [workflow('long', base), workflow('short', base + 1)])
      await insertSteps(
        c,
        Array.from({ length: 100 }, (_, i) => ({
          workflowId: 'long',
          functionId: i + 1,
          startedAt: base + i * 100,
          completedAt: base + i * 100 + 50,
          error: i === 60 ? 'boom' : null,
        })),
      )
      await insertSteps(c, [
        { workflowId: 'short', functionId: 1, startedAt: base, completedAt: base + 30 },
        { workflowId: 'short', functionId: 2, startedAt: base + 30, completedAt: base + 100 },
        { workflowId: 'short', functionId: 3, startedAt: base + 100, completedAt: null },
      ])
    })
    const page = await listWorkflows(
      reader.url,
      { range: everything, after: null, limit: 50 },
      settings,
    )
    const long = page.workflows.find((w) => w.id === 'long')
    const short = page.workflows.find((w) => w.id === 'short')
    expect(long?.bars).toHaveLength(24)
    expect(long?.bars.reduce((sum, bar) => sum + bar.steps, 0)).toBe(100)
    expect(long?.bars.reduce((sum, bar) => sum + bar.durationMs, 0)).toBe(5_000)
    const failed = long?.bars.flatMap((bar, index) => (bar.state === 'failed' ? [index] : []))
    expect(failed).toEqual([14])
    expect(long?.bars.filter((bar) => bar.state === 'running')).toEqual([])
    expect(short?.bars).toEqual([
      { state: 'completed', durationMs: 30, steps: 1 },
      { state: 'completed', durationMs: 70, steps: 1 },
      { state: 'running', durationMs: 0, steps: 1 },
    ])
  })

  it('gives a workflow with no steps no bars', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin((c) => insertWorkflows(c, [workflow('bare', base, { status: 'ENQUEUED' })]))
    const page = await listWorkflows(
      reader.url,
      { range: everything, after: null, limit: 50 },
      settings,
    )
    expect(page.workflows[0]?.bars).toEqual([])
  })
})

describe('the page and the total in one read', () => {
  it('returns the page and the total together, and no total when none is asked for', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin((c) =>
      insertWorkflows(c, [workflow('a', base), workflow('b', base + 1), workflow('c', base + 2)]),
    )
    const input = { range: everything, after: null, limit: 2 }
    const both = await readWorkflowList(reader.url, { ...input, totalRange: everything }, settings)
    expect(ids(both)).toEqual(['c', 'b'])
    expect(both.total).toEqual({ count: 3, capped: false })
    const pageOnly = await readWorkflowList(reader.url, { ...input, totalRange: null }, settings)
    expect(pageOnly.total).toBeNull()
  })
})

describe('the capped total', () => {
  it('counts exactly inside the range', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin((c) =>
      insertWorkflows(c, [
        workflow('a', base),
        workflow('b', base + 1),
        workflow('out', base + 5_000),
      ]),
    )
    expect(
      await countWorkflows(reader.url, { fromMs: base, toMs: base + 1_000 }, settings),
    ).toEqual({ count: 2, capped: false })
  })

  it('is exact at the cap and says "capped" above it', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    const insert = (from: number, to: number) =>
      db.admin((c) =>
        c.query(
          `INSERT INTO dbos.workflow_status (workflow_uuid, status, name, created_at)
           SELECT 'bulk-' || g, 'SUCCESS', 'bulk', ${base} + g FROM generate_series($1::int, $2::int) g`,
          [from, to],
        ),
      )
    await insert(1, countCap)
    expect(await countWorkflows(reader.url, everything, settings)).toEqual({
      count: countCap,
      capped: false,
    })
    await insert(countCap + 1, countCap + 5)
    expect(await countWorkflows(reader.url, everything, settings)).toEqual({
      count: countCap,
      capped: true,
    })
  })
})

describe('a query that runs past the timeout', () => {
  async function lockedDatabase() {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin((c) => insertWorkflows(c, [workflow('a', base)]))
    const locker = new pg.Client({ connectionString: db.adminDatabaseUrl })
    await locker.connect()
    await locker.query('BEGIN')
    await locker.query('LOCK TABLE dbos.workflow_status IN ACCESS EXCLUSIVE MODE')
    return { reader, locker }
  }

  it('fails with the message that suggests a narrower range, once, with no partial result', async () => {
    const { reader, locker } = await lockedDatabase()
    try {
      const started = Date.now()
      const failure = await listWorkflows(
        reader.url,
        { range: everything, after: null, limit: 50 },
        { statementTimeoutMs: 400, poolSize: 5 },
      ).then(
        () => null,
        (error: unknown) => error,
      )
      const elapsed = Date.now() - started
      expect(failure).toBeInstanceOf(QueryTimeoutError)
      expect((failure as Error).message).toMatch(/narrower time range/)
      expect(elapsed).toBeLessThan(400 * 3)
      const counted = await countWorkflows(reader.url, everything, {
        statementTimeoutMs: 400,
        poolSize: 5,
      }).then(
        () => null,
        (error: unknown) => error,
      )
      expect(counted).toBeInstanceOf(QueryTimeoutError)
    } finally {
      await locker.end()
    }
  })

  it('works again once the lock is gone, without any state left from the failure', async () => {
    const { reader, locker } = await lockedDatabase()
    await expect(
      listWorkflows(
        reader.url,
        { range: everything, after: null, limit: 50 },
        { statementTimeoutMs: 300, poolSize: 1 },
      ),
    ).rejects.toBeInstanceOf(QueryTimeoutError)
    await locker.query('ROLLBACK')
    await locker.end()
    const page = await listWorkflows(
      reader.url,
      { range: everything, after: null, limit: 50 },
      { statementTimeoutMs: 300, poolSize: 1 },
    )
    expect(ids(page)).toEqual(['a'])
  })
})

describe('the pool', () => {
  it('holds at most the configured number of connections to a DBOS database', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin((c) => insertWorkflows(c, [workflow('a', base)]))
    const locker = new pg.Client({ connectionString: db.adminDatabaseUrl })
    await locker.connect()
    await locker.query('BEGIN')
    await locker.query('LOCK TABLE dbos.workflow_status IN ACCESS EXCLUSIVE MODE')
    const calls = Array.from({ length: 6 }, () =>
      listWorkflows(
        reader.url,
        { range: everything, after: null, limit: 50 },
        { statementTimeoutMs: 5_000, poolSize: 2 },
      ),
    )
    const navigation = gateConnection(reader.url, { statementTimeoutMs: 5_000, poolSize: 2 })
    await new Promise((resolve) => setTimeout(resolve, 700))
    const open = await db.admin((c) =>
      c.query<{ n: string }>('SELECT count(*) AS n FROM pg_stat_activity WHERE usename = $1', [
        reader.name,
      ]),
    )
    expect(Number(open.rows[0]?.n)).toBe(2)
    await locker.query('ROLLBACK')
    await locker.end()
    const pages = await Promise.all(calls)
    expect(pages.map(ids)).toEqual(Array.from({ length: 6 }, () => ['a']))
    expect(await navigation).toEqual({ state: 'ok', schemaVersion: 132 })
  })

  it('says the connections are busy, not that the database is down, when none frees up', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin((c) => insertWorkflows(c, [workflow('a', base)]))
    const locker = new pg.Client({ connectionString: db.adminDatabaseUrl })
    await locker.connect()
    await locker.query('BEGIN')
    await locker.query('LOCK TABLE dbos.workflow_status IN ACCESS EXCLUSIVE MODE')
    const holding = listWorkflows(
      reader.url,
      { range: everything, after: null, limit: 50 },
      { statementTimeoutMs: 30_000, poolSize: 1 },
    )
    await new Promise((resolve) => setTimeout(resolve, 500))
    try {
      await expect(
        listWorkflows(
          reader.url,
          { range: everything, after: null, limit: 50 },
          { statementTimeoutMs: 30_000, poolSize: 1 },
        ),
      ).rejects.toBeInstanceOf(PoolBusyError)
    } finally {
      await locker.query('ROLLBACK')
      await locker.end()
    }
    expect(ids(await holding)).toEqual(['a'])
  }, 60_000)
})

describe('the read module under the real read-only role', () => {
  it.each([125, 132])('lists, counts and draws bars at schema %i', async (version) => {
    const db = await database(version)
    const reader = await db.makeRole('read', version)
    await db.admin(async (c) => {
      await insertWorkflows(c, [workflow('a', base), workflow('b', base + 1)])
      await insertSteps(c, [
        { workflowId: 'a', functionId: 1, startedAt: base, completedAt: base + 5 },
      ])
    })
    const page = await listWorkflows(
      reader.url,
      { range: everything, after: null, limit: 50 },
      settings,
    )
    expect(ids(page)).toEqual(['b', 'a'])
    expect(page.workflows[1]?.bars).toEqual([{ state: 'completed', durationMs: 5, steps: 1 }])
    expect(await countWorkflows(reader.url, everything, settings)).toEqual({
      count: 2,
      capped: false,
    })
  })

  it('still works when the SDK index is gone, because no statement names an index', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.admin(async (c) => {
      await insertWorkflows(c, [workflow('a', base), workflow('b', base + 1)])
      await c.query('DROP INDEX dbos.idx_workflow_status_created_at')
    })
    const page = await listWorkflows(
      reader.url,
      { range: everything, after: null, limit: 50 },
      settings,
    )
    expect(ids(page)).toEqual(['b', 'a'])
    expect(await countWorkflows(reader.url, everything, settings)).toEqual({
      count: 2,
      capped: false,
    })
  })

  it('cannot write: the role holds only SELECT and the session is read only', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    const client = new pg.Client({ connectionString: reader.url })
    await client.connect()
    try {
      await expect(
        client.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = 'a'"),
      ).rejects.toThrow(/permission denied/)
    } finally {
      await client.end()
    }
  })

  it('refuses a schema version outside the window before it reads anything', async () => {
    const db = await database()
    const reader = await db.makeRole('read')
    await db.setSchemaVersion(108)
    await expect(
      listWorkflows(reader.url, { range: everything, after: null, limit: 50 }, settings),
    ).rejects.toBeInstanceOf(UnsupportedSchemaVersionError)
  })
})

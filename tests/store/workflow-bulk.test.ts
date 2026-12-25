import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  type BulkScopeView,
  type BulkSeams,
  bulkScopeEndpoint,
  bulkStartEndpoint,
} from '../../src/server/actions/bulk'
import {
  BulkRegistry,
  type BulkRunView,
  ConfirmationStore,
} from '../../src/server/actions/bulkRuns'
import { bulkThroughClientWith } from '../../src/server/actions/client'
import { verifyChain } from '../../src/server/audit/chain'
import { createSignInGuard } from '../../src/server/auth/signInGuard'
import type { ConnectionDeps } from '../../src/server/connections/endpoints'
import { readBulkTargets } from '../../src/server/dbos/read'
import { indexCoverage } from '../../src/server/indexes/coverage'
import { defaultMigrationsDir, openStore, type Store } from '../../src/server/store'
import { resolveFilterSelection } from '../../src/server/workflows/bulkFilter'
import { createDbosDatabase, type DbosDatabase, insertWorkflows } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'

type ClientFactory = Parameters<typeof bulkThroughClientWith>[0]

const quiet = () => undefined
const created = Date.now() - 600_000

let storeDb: TestDatabase
let store: Store
let data: DbosDatabase
let readUrl = ''
let seams: BulkSeams
let counter = 0

async function cancelClient() {
  const client = new pg.Client({ connectionString: data.adminDatabaseUrl })
  await client.connect()
  return {
    cancelWorkflow: (id: string) =>
      client.query(
        `UPDATE dbos.workflow_status SET status = 'CANCELLED' WHERE workflow_uuid = $1`,
        [id],
      ),
    destroy: () => client.end(),
  }
}

function depsWith(bulkCap = 10_000): ConnectionDeps {
  return {
    pool: store.pool,
    authMode: 'insecure-no-auth',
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
    scanRows: 250_000,
    facetWorkMemMb: 64,
    bulkCap,
  }
}

function post(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function scope(action: string, selection: unknown, cap?: number) {
  const reply = await bulkScopeEndpoint(
    depsWith(cap),
    post(`/api/bulk-actions/${action}/scope`, { selection }),
    action,
    seams,
  )
  return { status: reply.status, body: (await reply.json()) as BulkScopeView & { error?: string } }
}

async function start(action: string, body: Record<string, unknown>) {
  const reply = await bulkStartEndpoint(
    depsWith(),
    post(`/api/bulk-actions/${action}/start`, body),
    action,
    seams,
  )
  return { status: reply.status, body: (await reply.json()) as { run: BulkRunView } }
}

async function seed(name: string, status: string, count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, (_, i) => `${name}-${String(i).padStart(5, '0')}`)
  await data.admin((client) =>
    insertWorkflows(
      client,
      ids.map((id, i) => ({ id, createdAt: created + i, status, name })),
    ),
  )
  return ids
}

async function statusOf(name: string): Promise<Record<string, number>> {
  const rows = await data.admin(
    async (client: pg.Client) =>
      (
        await client.query<{ status: string; n: string }>(
          'SELECT status, count(*) AS n FROM dbos.workflow_status WHERE name = $1 GROUP BY status',
          [name],
        )
      ).rows,
  )
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]))
}

beforeAll(async () => {
  storeDb = await createDatabase()
  store = await openStore(storeDb.url, defaultMigrationsDir, quiet)
  data = await createDbosDatabase(132, { workflowTables: true })
  readUrl = (await data.makeRole('both')).url
})

beforeEach(() => {
  seams = {
    target: async () => ({
      state: 'ready',
      connection: 'solo',
      connectionId: '7',
      readUrl,
      writeUrl: 'postgres://writer@db.example/app',
    }),
    readTargets: readBulkTargets,
    resolveFilter: resolveFilterSelection,
    perform: (_url, request, settings, report) =>
      bulkThroughClientWith(
        async () => (await cancelClient()) as unknown as Awaited<ReturnType<ClientFactory>>,
        request,
        settings,
        report,
      ),
    registry: new BulkRegistry(),
    confirmations: new ConfirmationStore(),
    batchSize: 100,
    now: () => Date.now(),
    newId: () => `run-${++counter}-${Math.random().toString(16).slice(2)}`,
    launch: (work) => {
      void work()
    },
  }
})

afterAll(async () => {
  await store?.close()
  await storeDb?.drop()
  await data?.drop()
})

describe('a bulk cancel of 1,000 workflows picked by a filter', () => {
  it('writes 1,007 audit rows with an intact hash chain and the skipped outcome the table now allows', async () => {
    const name = 'bulk-big'
    await seed(name, 'PENDING', 1_000)
    const finished = await seed('bulk-big-done', 'SUCCESS', 5)
    const confirmation = await scope('cancel', {
      kind: 'filter',
      query: `range=24h&name=${name}&name=bulk-big-done`,
    })
    expect(confirmation.status).toBe(200)
    expect(confirmation.body).toMatchObject({ selected: 1_005, applicable: 1_000, skipped: 5 })
    const began = Date.now()
    const started = await start('cancel', {
      token: confirmation.body.token,
      typedCount: 1_000,
    })
    expect(started.status).toBe(202)
    const registered = seams.registry.get(started.body.run.id)
    await registered?.done
    const seconds = (Date.now() - began) / 1_000
    console.info(`bulk cancel of 1,005 ids, 1,007 audit rows: ${seconds.toFixed(1)} s`)
    expect(registered).toMatchObject({ state: 'completed', succeeded: 1_000, failed: 0 })
    expect(await statusOf(name)).toEqual({ CANCELLED: 1_000 })

    const runId = started.body.run.id
    const rows = await store.pool.query<{
      id: string
      parent_entry_id: string | null
      outcome: string
      action: string
    }>(
      `SELECT id::text, parent_entry_id::text, outcome, action FROM audit_log
        WHERE parameters->>'runId' = $1 ORDER BY audit_log.id`,
      [runId],
    )
    expect(rows.rows).toHaveLength(1_007)
    const summaries = rows.rows.filter(
      (row) => row.parent_entry_id === null && row.action === 'bulk-cancel',
    )
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toMatchObject({ action: 'bulk-cancel', outcome: 'attempted' })
    const details = rows.rows.filter((row) => row.parent_entry_id === summaries[0]?.id)
    expect(details).toHaveLength(1_005)
    expect(details.filter((row) => row.outcome === 'skipped')).toHaveLength(finished.length)
    expect(details.filter((row) => row.outcome === 'succeeded')).toHaveLength(1_000)
    expect(rows.rows.filter((row) => row.action === 'bulk-cancel-finished')).toHaveLength(1)
    expect(await verifyChain(store.pool)).toMatchObject({ state: 'intact' })
  })
})

describe('the cap, with a smaller configured value and a larger selection', () => {
  it('refuses a filter that matches more than the cap and a list of ids longer than it', async () => {
    const name = 'bulk-capped'
    const ids = await seed(name, 'PENDING', 60)
    const byFilter = await scope('cancel', { kind: 'filter', query: `range=24h&name=${name}` }, 50)
    expect(byFilter.status).toBe(422)
    expect(byFilter.body.error).toBe('too_many')
    const byIds = await scope('cancel', { kind: 'ids', ids }, 50)
    expect(byIds.status).toBe(422)
    expect(await statusOf(name)).toEqual({ PENDING: 60 })
    const refusals = await store.pool.query<{ outcome: string }>(
      `SELECT outcome FROM audit_log WHERE action = 'bulk-cancel' AND message LIKE '%limit of 50%'`,
    )
    expect(refusals.rows.map((row) => row.outcome)).toEqual(['refused', 'refused'])
    expect(
      (await scope('cancel', { kind: 'filter', query: `range=24h&name=${name}` }, 60)).status,
    ).toBe(200)
  })
})

describe('the scan probe of a filter selection', () => {
  const asOfMs = Date.now()

  it('is not run when the selection is over the cap, because that selection is refused', async () => {
    const name = 'bulk-probe-over'
    await seed(name, 'PENDING', 12)
    const found = await resolveFilterSelection(
      depsWith(5),
      readUrl,
      `range=24h&name=${name}`,
      asOfMs,
    )
    expect(found.overCap).toBe(true)
    expect(found.window).toBeNull()
    expect(found.targets).toEqual([])
  })

  it('is run for a selection within the cap and reports no cut when the range holds the bound or fewer rows', async () => {
    const name = 'bulk-probe-within'
    await seed(name, 'PENDING', 4)
    const found = await resolveFilterSelection(
      depsWith(5),
      readUrl,
      `range=24h&name=${name}`,
      asOfMs,
    )
    expect(found.overCap).toBe(false)
    expect(found.targets).toHaveLength(4)
    expect(found.window).toMatchObject({ bounded: true, scanCut: false, scanSince: null })
  })
})

describe('a contains-search selection over an hour', () => {
  it('is refused without the trigram index and resolved with it', async () => {
    const name = 'bulk-contains'
    await seed(name, 'PENDING', 4)
    const query = 'range=24h&search=lk-contai&match=contains'
    const resolve = () => resolveFilterSelection(depsWith(5), readUrl, query, Date.now())
    const recheck = () =>
      indexCoverage.refresh(readUrl, { statementTimeoutMs: 10_000, poolSize: 2 })
    await expect(resolve()).rejects.toThrow(/limited to the last 1 hour/)
    await data.admin(async (client) => {
      await client.query('CREATE EXTENSION pg_trgm')
      await client.query(
        'CREATE INDEX bulk_trigram ON dbos.workflow_status USING gin (name gin_trgm_ops)',
      )
    })
    await recheck()
    const found = await resolve()
    expect(found.targets).toHaveLength(4)
    expect(found.window).toMatchObject({ bounded: false, searchBounded: false })
    await data.admin((client) => client.query('DROP INDEX dbos.bulk_trigram'))
    await recheck()
  })
})

describe('the state of an id between confirmation and its batch', () => {
  it('skips what changed and what was deleted, and reports them', async () => {
    const name = 'bulk-changed'
    const ids = await seed(name, 'PENDING', 10)
    const confirmation = await scope('cancel', { kind: 'ids', ids })
    await data.admin(async (client) => {
      await client.query(
        `UPDATE dbos.workflow_status SET status = 'SUCCESS' WHERE workflow_uuid = $1`,
        [ids[2]],
      )
      await client.query('DELETE FROM dbos.workflow_status WHERE workflow_uuid = $1', [ids[5]])
    })
    const started = await start('cancel', { token: confirmation.body.token, typedCount: 10 })
    const registered = seams.registry.get(started.body.run.id)
    await registered?.done
    expect(registered).toMatchObject({ state: 'completed', succeeded: 8, skipped: 2, failed: 0 })
    expect(registered?.skippedItems.map((item) => item.id)).toEqual([ids[2], ids[5]])
    expect(await verifyChain(store.pool)).toMatchObject({ state: 'intact' })
  })
})

describe('a state change that the action would still apply to', () => {
  it('is skipped too, because the id is acted on only in the state the confirmation saw', async () => {
    const name = 'bulk-still-applies'
    const ids = await seed(name, 'PENDING', 3)
    const confirmation = await scope('cancel', { kind: 'ids', ids })
    await data.admin((client) =>
      client.query(`UPDATE dbos.workflow_status SET status = 'ENQUEUED' WHERE workflow_uuid = $1`, [
        ids[1],
      ]),
    )
    const started = await start('cancel', { token: confirmation.body.token, typedCount: 3 })
    const registered = seams.registry.get(started.body.run.id)
    await registered?.done
    expect(registered).toMatchObject({ state: 'completed', succeeded: 2, skipped: 1 })
    expect(registered?.skippedItems[0]?.reason).toBe(
      'It was selected at confirmation, but its state changed since: it was PENDING and is now ENQUEUED.',
    )
    expect(await statusOf(name)).toEqual({ CANCELLED: 2, ENQUEUED: 1 })
  })
})

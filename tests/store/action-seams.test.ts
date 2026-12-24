import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { withheldMessage } from '../../src/server/actions/audit'
import { cancelEndpoint, type Seams, scopeOf } from '../../src/server/actions/cancel'
import { cancelThroughClient, deleteThroughClient } from '../../src/server/actions/client'
import { type DeleteSeams, deleteEndpoint } from '../../src/server/actions/delete'
import { createSignInGuard } from '../../src/server/auth/signInGuard'
import type { ConnectionDeps } from '../../src/server/connections/endpoints'
import { defaultMigrationsDir, openStore, type Store } from '../../src/server/store'
import { createDbosDatabase, type DbosDatabase } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'

const quiet = () => undefined

let storeDb: TestDatabase
let store: Store
let data: DbosDatabase
let readUrl = ''
let performed: string[] = []
let writeUrl: string | null = null

const created = Date.now() - 60_000
const scope = scopeOf('7', ['wf-seam'])

function depsWith(pool: pg.Pool, actionTimeoutMs = 30_000): ConnectionDeps {
  return {
    pool,
    authMode: 'insecure-no-auth',
    sessionIdleTimeoutHours: 8,
    sessionMaxHours: 168,
    absentUserHash: '',
    signInGuard: createSignInGuard(),
    allowedHosts: [],
    oidc: undefined,
    encryptionKey: Buffer.alloc(32, 1),
    statementTimeoutMs: 10_000,
    actionTimeoutMs,
    poolSize: 2,
    pollListSeconds: 5,
    pollOverviewSeconds: 30,
    indexRecheckSeconds: 300,
    sortCap: 10_000,
    scanRows: 250_000,
    facetWorkMemMb: 64,
    bulkCap: 10_000,
  }
}

function seams(perform?: Seams['perform']): Seams {
  return {
    perform:
      perform ??
      (async (url, request, settings) => {
        performed.push(`${url}:${request.workflowId}:${settings.deadlineMs}`)
      }),
    target: async () => ({
      state: 'ready',
      connection: 'solo',
      connectionId: '7',
      readUrl,
      writeUrl,
    }),
  }
}

function post(body: Record<string, unknown> = {}): Request {
  return new Request('http://localhost/api/workflow-actions/cancel', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wf-seam', expectedCount: 1, scope, ...body }),
  })
}

async function auditRows() {
  const result = await store.pool.query<{ outcome: string; message: string | null; actor: string }>(
    'SELECT outcome, message, actor FROM audit_log ORDER BY id',
  )
  return result.rows
}

async function auditCount() {
  return (await auditRows()).length
}

beforeAll(async () => {
  storeDb = await createDatabase()
  store = await openStore(storeDb.url, defaultMigrationsDir, quiet)
  data = await createDbosDatabase(132, { workflowTables: true })
  const role = await data.makeRole('both')
  readUrl = role.url
  await data.admin((c) =>
    c.query(
      `INSERT INTO dbos.workflow_status
         (workflow_uuid, status, name, created_at, updated_at, application_name)
       VALUES ('wf-seam', 'PENDING', 'sleeper', $1, $1, 'shop')`,
      [created],
    ),
  )
})

beforeEach(() => {
  performed = []
})

afterAll(async () => {
  await store?.close()
  await storeDb?.drop()
  await data?.drop()
})

describe('an action on a connection with no write credential', () => {
  it('is refused with a clear message, never reaches the client and is audited', async () => {
    writeUrl = null
    const before = await auditCount()
    const reply = await cancelEndpoint(depsWith(store.pool), post(), seams())
    expect(reply.status).toBe(409)
    const body = (await reply.json()) as { error: string; message: string }
    expect(body.error).toBe('no_write_credential')
    expect(body.message).toBe(
      'This connection has no write credential, so it cannot change workflows. Add a write URL to the connection first.',
    )
    expect(performed).toEqual([])
    expect((await auditRows()).slice(before)).toEqual([
      { outcome: 'refused', message: body.message, actor: 'anonymous' },
    ])
  })

  it('calls the client with the write URL and the action deadline once there is one', async () => {
    writeUrl = 'postgres://writer@db.example/app'
    const reply = await cancelEndpoint(depsWith(store.pool, 12_000), post(), seams())
    expect(reply.status).toBe(200)
    expect(performed).toEqual(['postgres://writer@db.example/app:wf-seam:12000'])
  })
})

describe('the audit entries of one action', () => {
  it('records the attempt before the client runs and the outcome after it', async () => {
    writeUrl = 'postgres://writer@db.example/app'
    const before = await auditCount()
    let seenDuringTheCall: string[] = []
    const reply = await cancelEndpoint(
      depsWith(store.pool),
      post(),
      seams(async () => {
        seenDuringTheCall = (await auditRows()).slice(before).map((r) => r.outcome)
      }),
    )
    expect(reply.status).toBe(200)
    expect(seenDuringTheCall).toEqual(['attempted'])
    expect((await auditRows()).slice(before).map((r) => r.outcome)).toEqual([
      'attempted',
      'succeeded',
    ])
  })

  it('does not start the action when the attempt cannot be recorded', async () => {
    writeUrl = 'postgres://writer@db.example/app'
    const withoutTable = new pg.Pool({ connectionString: data.adminDatabaseUrl })
    try {
      const reply = await cancelEndpoint(depsWith(withoutTable), post(), seams())
      expect(reply.status).toBe(500)
      const body = (await reply.json()) as { error: string; message: string; outcome: string }
      expect(body.error).toBe('audit_failed')
      expect(body.outcome).toBe('not_started')
      expect(body.message).toMatch(/was not started/)
      expect(performed).toEqual([])
    } finally {
      await withoutTable.end()
    }
  })

  it('reports a success whose outcome entry cannot be written, with the real outcome', async () => {
    writeUrl = 'postgres://writer@db.example/app'
    const before = await auditCount()
    let calls = 0
    const flaky = {
      query: (...args: Parameters<pg.Pool['query']>) => {
        calls += 1
        if (calls > 1) {
          return Promise.reject(new Error('disk full'))
        }
        return store.pool.query(...args)
      },
    } as unknown as pg.Pool
    const reply = await cancelEndpoint(depsWith(flaky), post(), seams())
    expect(reply.status).toBe(500)
    const body = (await reply.json()) as { error: string; message: string; outcome: string }
    expect(body.error).toBe('audit_failed')
    expect(body.outcome).toBe('succeeded')
    expect(performed).toHaveLength(1)
    expect((await auditRows()).slice(before).map((r) => r.outcome)).toEqual(['attempted'])
  })

  it('withholds an outcome message that carries a credential but still records the outcome', async () => {
    writeUrl = 'postgres://writer@db.example/app'
    const before = await auditCount()
    class DBOSLeakyError extends Error {
      constructor() {
        super('could not reach postgres://writer:hunter2@db.example/app')
        this.name = 'DBOSLeakyError'
      }
    }
    const reply = await cancelEndpoint(
      depsWith(store.pool),
      post(),
      seams(async () => {
        throw new DBOSLeakyError()
      }),
    )
    expect(reply.status).toBe(502)
    const text = JSON.stringify(await reply.json())
    expect(text).not.toContain('hunter2')
    expect(text).toContain(withheldMessage)
    const rows = (await auditRows()).slice(before)
    expect(rows.map((r) => r.outcome)).toEqual(['attempted', 'failed'])
    expect(JSON.stringify(rows)).not.toContain('hunter2')
    expect(rows[1]?.message).toBe(withheldMessage)
  })
})

describe('a write database that does not answer', () => {
  it('is reported with an unknown outcome inside the deadline, and audited as attempted', async () => {
    writeUrl = 'postgres://dbosui:secret-pw-1@127.0.0.1:1/unreachable'
    const before = await auditCount()
    const started = Date.now()
    const reply = await cancelEndpoint(
      depsWith(store.pool, 1_500),
      post(),
      seams(cancelThroughClient),
    )
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(reply.status).toBe(502)
    const body = (await reply.json()) as { error: string; message: string }
    expect(body.error).toBe('action_failed')
    expect(body.message).toMatch(/did not answer within 2 seconds, so the outcome is unknown/)
    expect(JSON.stringify(body)).not.toContain('secret-pw-1')
    const rows = (await auditRows()).slice(before)
    expect(rows.map((r) => r.outcome)).toEqual(['attempted', 'attempted'])
    expect(rows[1]?.message).toBe(body.message)
    expect(JSON.stringify(rows)).not.toContain('secret-pw-1')
  })
})

describe('a delete through the same framework', () => {
  const finishedScope = scopeOf('7', ['wf-seam-done', 'SUCCESS', String(created)])

  function deleteSeams(perform?: DeleteSeams['perform']): DeleteSeams {
    return {
      perform:
        perform ??
        (async (url, request, settings) => {
          performed.push(
            `${url}:${request.workflowId}:${request.deleteChildren}:${settings.deadlineMs}`,
          )
        }),
      target: async () => ({
        state: 'ready',
        connection: 'solo',
        connectionId: '7',
        readUrl,
        writeUrl,
      }),
    }
  }

  function remove(body: Record<string, unknown> = {}): Request {
    return new Request('http://localhost/api/workflow-actions/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'wf-seam-done', expectedCount: 1, scope: finishedScope, ...body }),
    })
  }

  beforeAll(async () => {
    await data.admin((c) =>
      c.query(
        `INSERT INTO dbos.workflow_status
           (workflow_uuid, status, name, created_at, updated_at, application_name)
         VALUES ('wf-seam-done', 'SUCCESS', 'sleeper', $1, $1, 'shop'),
                ('wf-seam-kid', 'SUCCESS', 'sleeper', $1, $1, 'shop')`,
        [created],
      ),
    )
    await data.admin((c) =>
      c.query(
        "UPDATE dbos.workflow_status SET parent_workflow_id = 'wf-seam-done' WHERE workflow_uuid = 'wf-seam-kid'",
      ),
    )
  })

  it('is refused without a write credential, never reaches the client and is audited', async () => {
    writeUrl = null
    const before = await auditCount()
    const reply = await deleteEndpoint(depsWith(store.pool), remove(), deleteSeams())
    expect(reply.status).toBe(409)
    expect(((await reply.json()) as { error: string }).error).toBe('no_write_credential')
    expect(performed).toEqual([])
    expect((await auditRows()).slice(before).map((r) => r.outcome)).toEqual(['refused'])
  })

  it('records the attempt before the client runs, and reports a delete that left the workflow behind as failed', async () => {
    writeUrl = 'postgres://writer@db.example/app'
    const before = await auditCount()
    let seenDuringTheCall: string[] = []
    const reply = await deleteEndpoint(
      depsWith(store.pool, 12_000),
      remove({ deleteChildren: false }),
      deleteSeams(async () => {
        seenDuringTheCall = (await auditRows()).slice(before).map((r) => r.outcome)
      }),
    )
    expect(seenDuringTheCall).toEqual(['attempted'])
    expect((await auditRows()).slice(before).map((r) => r.outcome)).toEqual(['attempted', 'failed'])
    expect(reply.status).toBe(502)
    expect(((await reply.json()) as { message: string }).message).toBe(
      'The deletion ran, but 1 of the 1 workflows are still in the DBOS database. The cause is not known; check them before trying again.',
    )
  })

  it('passes the children option and the action deadline to the client', async () => {
    writeUrl = 'postgres://writer@db.example/app'
    const without = await deleteEndpoint(depsWith(store.pool, 12_000), remove(), deleteSeams())
    expect(without.status).toBe(502)
    const withChildren = await deleteEndpoint(
      depsWith(store.pool, 12_000),
      remove({
        deleteChildren: true,
        expectedCount: 2,
        scope: scopeOf('7', ['wf-seam-done', 'SUCCESS', String(created), 'wf-seam-kid:SUCCESS']),
      }),
      deleteSeams(),
    )
    expect(withChildren.status).toBe(502)
    expect(performed).toEqual([
      'postgres://writer@db.example/app:wf-seam-done:false:12000',
      'postgres://writer@db.example/app:wf-seam-done:true:12000',
    ])
  })

  it('reads back every workflow, not only the first, and fails loudly when one is left', async () => {
    writeUrl = 'postgres://writer@db.example/app'
    const reply = await deleteEndpoint(
      depsWith(store.pool),
      remove({
        deleteChildren: true,
        expectedCount: 2,
        scope: scopeOf('7', ['wf-seam-done', 'SUCCESS', String(created), 'wf-seam-kid:SUCCESS']),
      }),
      deleteSeams(async () => {
        await data.admin((c) =>
          c.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = 'wf-seam-done'"),
        )
      }),
    )
    expect(reply.status).toBe(502)
    expect(((await reply.json()) as { message: string }).message).toMatch(
      /1 of the 2 workflows are still in the DBOS database/,
    )
    await data.admin((c) =>
      c.query(
        `INSERT INTO dbos.workflow_status
           (workflow_uuid, status, name, created_at, updated_at, application_name)
         VALUES ('wf-seam-done', 'SUCCESS', 'sleeper', $1, $1, 'shop')`,
        [created],
      ),
    )
  })

  it('reports a delete whose outcome entry cannot be written, with the real outcome', async () => {
    writeUrl = 'postgres://writer@db.example/app'
    let calls = 0
    const flaky = {
      query: (...args: Parameters<pg.Pool['query']>) => {
        calls += 1
        if (calls > 1) {
          return Promise.reject(new Error('disk full'))
        }
        return store.pool.query(...args)
      },
    } as unknown as pg.Pool
    const reply = await deleteEndpoint(
      depsWith(flaky),
      remove({ expectedCount: 1 }),
      deleteSeams(async () => {
        await data.admin((c) =>
          c.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = 'wf-seam-done'"),
        )
      }),
    )
    expect(reply.status).toBe(500)
    const body = (await reply.json()) as { error: string; outcome: string }
    expect(body.error).toBe('audit_failed')
    expect(body.outcome).toBe('succeeded')
    await data.admin((c) =>
      c.query(
        `INSERT INTO dbos.workflow_status
           (workflow_uuid, status, name, created_at, updated_at, application_name)
         VALUES ('wf-seam-done', 'SUCCESS', 'sleeper', $1, $1, 'shop')`,
        [created],
      ),
    )
  })

  it('reports a write database that does not answer with an unknown outcome, and audits it as attempted', async () => {
    writeUrl = 'postgres://dbosui:secret-pw-2@127.0.0.1:1/unreachable'
    const before = await auditCount()
    const reply = await deleteEndpoint(
      depsWith(store.pool, 1_500),
      remove(),
      deleteSeams(deleteThroughClient),
    )
    expect(reply.status).toBe(502)
    const body = (await reply.json()) as { error: string; message: string }
    expect(body.error).toBe('action_failed')
    expect(body.message).toMatch(/so the outcome is unknown/)
    expect(JSON.stringify(body)).not.toContain('secret-pw-2')
    const rows = (await auditRows()).slice(before)
    expect(rows.map((r) => r.outcome)).toEqual(['attempted', 'attempted'])
    expect(JSON.stringify(rows)).not.toContain('secret-pw-2')
  })
})

import { afterAll, describe, expect, it } from 'vitest'
import { checkConnection, differingFacts, readSchemaVersion } from '../../src/server/dbos/check'
import { UnsupportedSchemaVersionError } from '../../src/server/dbos/errors'
import { gateConnection, withGatedReadSession } from '../../src/server/dbos/gate'
import { withReadOnlySession } from '../../src/server/dbos/session'
import * as statements from '../../src/server/dbos/statements'
import {
  supportedSchemaVersions,
  unsupportedSchemaVersionMessage,
} from '../../src/server/dbos/window'
import {
  contractReadFor,
  contractWriteGrants,
  createDbosDatabase,
  type DbosDatabase,
  type TestRole,
} from './dbos'

const firstUnsupported = supportedSchemaVersions.max + 1

const created: DbosDatabase[] = []

async function database(version: number): Promise<DbosDatabase> {
  const made = await createDbosDatabase(version)
  created.push(made)
  return made
}

afterAll(async () => {
  await Promise.all(created.map((made) => made.drop()))
}, 240_000)

function summary(report: Awaited<ReturnType<typeof checkConnection>>) {
  return report.failures.map((f) =>
    `${f.name} ${f.credential} ${f.object ?? ''} ${f.privilege ?? ''}`.trim(),
  )
}

describe('a credential with exactly the measured grants', () => {
  it.each([125, 130, 131, 132, supportedSchemaVersions.max])(
    'passes at schema %i, with and without a read-only url',
    async (version) => {
      const db = await database(version)
      const read = await db.makeRole('read')
      const write = await db.makeRole('write')
      const both = await db.makeRole('both')

      const pair = await checkConnection({ readUrl: read.url, writeUrl: write.url })
      expect(pair.failures).toEqual([])
      expect(pair.ok).toBe(true)
      expect(pair.schemaVersion).toBe(version)
      expect(pair.postgresVersions.map((v) => v.credential)).toEqual(['read', 'write'])

      const single = await checkConnection({ readUrl: null, writeUrl: both.url })
      expect(single.failures).toEqual([])
      expect(single.schemaVersion).toBe(version)
      expect(single.postgresVersions.map((v) => v.credential)).toEqual(['single'])
    },
  )

  it('needs external_objects from schema 131 and not before', async () => {
    const early = await database(130)
    const late = await database(131)
    const earlyRead = await early.makeRole('read')
    const lateRead = await late.makeRole('read')
    await late.admin((c) => c.query(`REVOKE SELECT ON dbos.external_objects FROM ${lateRead.name}`))
    expect((await checkConnection({ readUrl: earlyRead.url, writeUrl: earlyRead.url })).ok).toBe(
      false,
    )
    const report = await checkConnection({ readUrl: lateRead.url, writeUrl: lateRead.url })
    expect(summary(report)).toContain('missing-privilege read dbos.external_objects SELECT')
  })
})

describe('removing one grant at a time', () => {
  it('names each missing read-only privilege by table and privilege', async () => {
    const db = await database(132)
    const write = await db.makeRole('write')
    for (const table of contractReadFor(132)) {
      const role = await db.makeRole('read')
      await db.admin((c) => c.query(`REVOKE SELECT ON dbos.${table} FROM ${role.name}`))
      const report = await checkConnection({ readUrl: role.url, writeUrl: write.url })
      expect(report.ok).toBe(false)
      expect(summary(report), `without SELECT on ${table}`).toEqual([
        `missing-privilege read dbos.${table} SELECT`,
      ])
    }
  })

  it('names each missing write privilege by table and privilege', async () => {
    const db = await database(132)
    const read = await db.makeRole('read')
    for (const [table, privileges] of contractWriteGrants) {
      for (const privilege of privileges) {
        const role = await db.makeRole('write')
        await db.admin((c) => c.query(`REVOKE ${privilege} ON dbos.${table} FROM ${role.name}`))
        const report = await checkConnection({ readUrl: read.url, writeUrl: role.url })
        expect(summary(report), `without ${privilege} on ${table}`).toEqual([
          `missing-privilege write dbos.${table} ${privilege}`,
        ])
      }
    }
  })

  it('names missing USAGE on the schema for a write credential', async () => {
    const db = await database(132)
    const read = await db.makeRole('read')
    const role = await db.makeRole('write')
    await db.admin((c) => c.query(`REVOKE USAGE ON SCHEMA dbos FROM ${role.name}`))
    const report = await checkConnection({ readUrl: read.url, writeUrl: role.url })
    expect(summary(report)).toEqual(['missing-privilege write schema dbos USAGE'])
  })

  it('lists every missing privilege together, and a read credential that cannot read the version', async () => {
    const db = await database(132)
    const write = await db.makeRole('write')
    const role = await db.makeRole('read')
    await db.admin(async (c) => {
      await c.query(`REVOKE SELECT ON dbos.dbos_migrations, dbos.workflow_status FROM ${role.name}`)
    })
    const report = await checkConnection({ readUrl: role.url, writeUrl: write.url })
    expect(summary(report)).toEqual([
      'missing-privilege read dbos.dbos_migrations SELECT',
      'missing-privilege read dbos.workflow_status SELECT',
    ])
    expect(report.schemaVersion).toBeNull()

    const noUsage = await db.makeRole('read')
    await db.admin((c) => c.query(`REVOKE USAGE ON SCHEMA dbos FROM ${noUsage.name}`))
    const second = await checkConnection({ readUrl: noUsage.url, writeUrl: write.url })
    expect(summary(second)).toEqual(['missing-privilege read schema dbos USAGE'])
  })

  it('says what a single url is missing from both sets', async () => {
    const db = await database(132)
    const readOnly = await db.makeRole('read')
    const report = await checkConnection({ readUrl: null, writeUrl: readOnly.url })
    const expected = contractWriteGrants.flatMap(([table, privileges]) =>
      privileges
        .filter((p) => p !== 'SELECT')
        .map((p) => `missing-privilege single dbos.${table} ${p}`),
    )
    expect(summary(report).sort()).toEqual(expected.sort())
  })

  it('names a table the DBOS schema lacks', async () => {
    const db = await database(132)
    const role = await db.makeRole('read')
    await db.admin((c) => c.query('DROP TABLE dbos.event_dispatch_kv'))
    await db.admin((c) => c.query('DROP TABLE dbos.workflow_events_history'))
    const report = await checkConnection({ readUrl: role.url, writeUrl: role.url })
    expect(summary(report)).toContain('table-missing read dbos.workflow_events_history')
  })

  it('refuses a database that has no DBOS schema', async () => {
    const db = await database(132)
    const role = await db.makeRole('none')
    await db.admin((c) => c.query('ALTER SCHEMA dbos RENAME TO not_dbos'))
    const report = await checkConnection({ readUrl: role.url, writeUrl: role.url })
    expect(summary(report)).toEqual([
      'schema-missing read schema dbos',
      'schema-missing write schema dbos',
    ])
  })
})

describe('the schema window', () => {
  it.each([108, supportedSchemaVersions.min - 1, firstUnsupported])(
    'reports schema %i and nothing else, even for credentials with no grants',
    async (version) => {
      const message = unsupportedSchemaVersionMessage(version)
      const db = await database(version)
      const read = await db.makeRole('none')
      await db.admin(async (c) => {
        await c.query(`GRANT USAGE ON SCHEMA dbos TO ${read.name}`)
        await c.query(`GRANT SELECT ON dbos.dbos_migrations TO ${read.name}`)
      })
      const stranger: TestRole = { ...read, url: read.url.replace(read.password, 'wrong-password') }
      const report = await checkConnection({ readUrl: read.url, writeUrl: stranger.url })
      expect(report.ok).toBe(false)
      expect(report.failures).toEqual([
        { name: 'unsupported-schema-version', credential: 'read', message },
      ])
      expect(report.schemaVersion).toBe(version)
    },
  )

  it('leaves the older database exactly as it was', async () => {
    const db = await database(108)
    const read = await db.makeRole('read', 108)
    const write = await db.makeRole('write', 108)
    const before = await db.fingerprint()
    const report = await checkConnection({ readUrl: read.url, writeUrl: write.url })
    expect(summary(report)).toEqual(['unsupported-schema-version read'])
    expect(await db.fingerprint()).toBe(before)
  })

  it('applies the same window on every use, not only when saving', async () => {
    const db = await database(132)
    const read = await db.makeRole('read')
    let ran = 0
    const ok = await withGatedReadSession(read.url, async (_session, version) => {
      ran += 1
      return version
    })
    expect(ok).toBe(132)
    expect(ran).toBe(1)
    expect(await gateConnection(read.url)).toEqual({ state: 'ok', schemaVersion: 132 })

    await db.setSchemaVersion(firstUnsupported)
    await expect(
      withGatedReadSession(read.url, async () => {
        ran += 1
      }),
    ).rejects.toThrow(UnsupportedSchemaVersionError)
    expect(ran).toBe(1)
    expect(await gateConnection(read.url)).toEqual({
      state: 'unsupported',
      schemaVersion: firstUnsupported,
      message: unsupportedSchemaVersionMessage(firstUnsupported),
    })
  })
})

describe('the check never writes', () => {
  it('leaves rows, row versions, the catalog and the roles untouched', async () => {
    const db = await database(132)
    const read = await db.makeRole('read')
    const write = await db.makeRole('write')
    const both = await db.makeRole('both')
    const before = await db.fingerprint()
    expect((await checkConnection({ readUrl: read.url, writeUrl: write.url })).ok).toBe(true)
    expect((await checkConnection({ readUrl: null, writeUrl: both.url })).ok).toBe(true)
    await db.admin((c) => c.query(`REVOKE INSERT ON dbos.workflow_status FROM ${write.name}`))
    const afterRevoke = await db.fingerprint()
    expect((await checkConnection({ readUrl: read.url, writeUrl: write.url })).ok).toBe(false)
    expect(await db.fingerprint()).toBe(afterRevoke)
    expect(before).not.toBe(afterRevoke)
  })

  it('runs every statement in a read-only transaction', async () => {
    const db = await database(132)
    const both = await db.makeRole('both')
    const state = await withReadOnlySession(both.url, async (session) => {
      const [server] = await session.rows<{ read_only: string }>(statements.serverVersion)
      return server?.read_only
    })
    expect(state).toBe('on')
  })

  it('stops a statement that runs past the timeout', async () => {
    const db = await database(132)
    await db.admin(async (c) => {
      await c.query('DROP TABLE dbos.dbos_migrations')
      await c.query(
        'CREATE VIEW dbos.dbos_migrations AS SELECT 132::bigint AS version FROM pg_sleep(3)',
      )
    })
    const both = await db.makeRole('both')
    await expect(
      withReadOnlySession(both.url, (session) => readSchemaVersion(session), {
        statementTimeoutMs: 300,
      }),
    ).rejects.toThrow(/statement timeout/)
    expect(await gateConnection(both.url, { statementTimeoutMs: 300 })).toEqual({
      state: 'unreachable',
      message: 'the statement ran past the statement timeout',
    })
  })

  it('fails the operation when the connection is lost, instead of carrying on', async () => {
    const db = await database(132)
    const both = await db.makeRole('both')
    await expect(
      withReadOnlySession(both.url, async (session) => {
        await db.admin((c) =>
          c.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${both.name}'`,
          ),
        )
        return session.rows(statements.serverVersion)
      }),
    ).rejects.toThrow()
  })
})

describe('a statement is checked again when it runs', () => {
  const forge = (text: string) =>
    Object.freeze({ text }) as unknown as typeof statements.serverVersion

  it.each([
    ['DELETE FROM dbos.workflow_status', /must start with SELECT/],
    ['WITH x AS (DELETE FROM dbos.queues RETURNING 1) SELECT 1', /must start with SELECT/],
    ['SELECT 1; DROP TABLE dbos.queues', /single statement/],
    ['SELECT 1 -- DELETE', /comment/],
    ['SELECT 1 /* x */', /comment/],
    ["SELECT nextval('dbos.s')", /nextval/],
    ["SELECT set_config('transaction_read_only', 'off', false)", /set_config/],
    ["SELECT pg_notify('a', 'b')", /pg_notify/],
    ['SELECT pg_terminate_backend(1)', /pg_terminate_backend/],
    ['SELECT txid_current()', /txid_current/],
    ["SELECT pg_read_file('/etc/passwd')", /pg_read_file/],
    ['SELECT lo_unlink(1)', /lo_unlink/],
    ['SELECT * FROM dbos.queues FOR UPDATE', /FOR UPDATE/i],
    ['SELECT * INTO dbos.copy FROM dbos.queues', /INTO/i],
  ])('refuses a forged statement: %s', async (text, message) => {
    const db = await database(132)
    const both = await db.makeRole('both')
    await expect(
      withReadOnlySession(both.url, (session) => session.rows(forge(text))),
    ).rejects.toThrow(message)
  })

  it('lets every statement the modules declare through', () => {
    for (const [name, value] of Object.entries(statements)) {
      if (typeof value === 'object') {
        expect(() => statements.assertReadOnlyStatement(value.text), name).not.toThrow()
      }
    }
  })
})

describe('both urls must reach the same database', () => {
  it('refuses a write url on another database of the same cluster, whatever its schema version', async () => {
    const read = await database(132)
    const readRole = await read.makeRole('read')
    for (const version of [108, 132, firstUnsupported]) {
      const other = await database(version)
      const writeRole = await other.makeRole('write', version)
      const report = await checkConnection({ readUrl: readRole.url, writeUrl: writeRole.url })
      expect(report.ok, `write url on schema ${version}`).toBe(false)
      expect(report.failures).toEqual([
        {
          name: 'different-database',
          credential: 'write',
          message: expect.stringMatching(
            /^the write URL does not reach the same database as the read-only URL: the database and the dbos schema differ$/,
          ),
        },
      ])
      expect(JSON.stringify(report)).not.toContain(other.name)
    }
  })

  it('accepts two different credentials and two different routes to one database', async () => {
    const db = await database(132)
    const read = await db.makeRole('read')
    const write = await db.makeRole('write')
    expect((await checkConnection({ readUrl: read.url, writeUrl: write.url })).ok).toBe(true)
    const viaOtherName = new URL(write.url)
    viaOtherName.searchParams.set('application_name', 'dbos-ui-test')
    expect(
      (await checkConnection({ readUrl: read.url, writeUrl: viaOtherName.toString() })).ok,
    ).toBe(true)
  })

  it('tells the cluster from the database when the names match', () => {
    const base = {
      database: 'orders',
      databaseOid: '16400',
      systemIdentifier: '1',
      schemaOid: '16401',
    }
    expect(differingFacts(base, { ...base })).toEqual([])
    expect(differingFacts(base, { ...base, systemIdentifier: '2' })).toEqual(['Postgres cluster'])
    expect(differingFacts(base, { ...base, database: 'billing', databaseOid: '16500' })).toEqual([
      'database',
    ])
    expect(differingFacts(base, { ...base, schemaOid: '16999' })).toEqual(['dbos schema'])
    expect(
      differingFacts(base, {
        database: 'x',
        databaseOid: '1',
        systemIdentifier: '9',
        schemaOid: null,
      }),
    ).toEqual(['Postgres cluster', 'database', 'dbos schema'])
  })
})

describe('a credential that holds more than it needs', () => {
  it.each(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'])(
    'names the table for a read-only role that holds %s',
    async (privilege) => {
      const db = await database(132)
      const write = await db.makeRole('write')
      for (const table of contractReadFor(132)) {
        const role = await db.makeRole('read')
        await db.admin((c) => c.query(`GRANT ${privilege} ON dbos.${table} TO ${role.name}`))
        const report = await checkConnection({ readUrl: role.url, writeUrl: write.url })
        expect(summary(report), `${privilege} on ${table}`).toEqual([
          `excess-privilege read dbos.${table} ${privilege}`,
        ])
      }
    },
  )

  it('names a superuser, and says nothing else about it', async () => {
    const db = await database(132)
    const write = await db.makeRole('write')
    const root = await db.makeSuperuser()
    const report = await checkConnection({ readUrl: root.url, writeUrl: write.url })
    expect(summary(report)).toEqual(['excess-privilege read role SUPERUSER'])
    const asWrite = await checkConnection({
      readUrl: (await db.makeRole('read')).url,
      writeUrl: root.url,
    })
    expect(summary(asWrite)).toEqual(['excess-privilege write role SUPERUSER'])
  })

  it('names a table the role owns and the schema it owns', async () => {
    const db = await database(132)
    const write = await db.makeRole('write')
    const owner = await db.makeRole('read')
    await db.admin((c) => c.query(`ALTER TABLE dbos.workflow_status OWNER TO ${owner.name}`))
    expect(summary(await checkConnection({ readUrl: owner.url, writeUrl: write.url }))).toEqual([
      'excess-privilege read dbos.workflow_status OWNERSHIP',
    ])
    const schemaOwner = await db.makeRole('read')
    await db.admin((c) => c.query(`ALTER SCHEMA dbos OWNER TO ${schemaOwner.name}`))
    expect(
      summary(await checkConnection({ readUrl: schemaOwner.url, writeUrl: write.url })),
    ).toEqual(['excess-privilege read schema dbos OWNERSHIP'])
  })

  it('names TRUNCATE on a table for a write role', async () => {
    const db = await database(132)
    const read = await db.makeRole('read')
    for (const [table] of contractWriteGrants) {
      const role = await db.makeRole('write')
      await db.admin((c) => c.query(`GRANT TRUNCATE ON dbos.${table} TO ${role.name}`))
      const report = await checkConnection({ readUrl: read.url, writeUrl: role.url })
      expect(summary(report), `TRUNCATE on ${table}`).toEqual([
        `excess-privilege write dbos.${table} TRUNCATE`,
      ])
    }
    const single = await db.makeRole('both')
    await db.admin((c) => c.query(`GRANT TRUNCATE ON dbos.queues TO ${single.name}`))
    expect(summary(await checkConnection({ readUrl: null, writeUrl: single.url }))).toEqual([
      'excess-privilege single dbos.queues TRUNCATE',
    ])
  })

  it('names a function the role was granted EXECUTE on, but not the default PUBLIC grant', async () => {
    const db = await database(132)
    const read = await db.makeRole('read')
    const role = await db.makeRole('write')
    expect((await checkConnection({ readUrl: read.url, writeUrl: role.url })).ok).toBe(true)
    await db.admin((c) =>
      c.query(`GRANT EXECUTE ON FUNCTION dbos.enqueue_workflow() TO ${role.name}`),
    )
    expect(summary(await checkConnection({ readUrl: read.url, writeUrl: role.url }))).toEqual([
      'excess-privilege write dbos.enqueue_workflow() EXECUTE',
    ])
    await db.admin((c) => c.query(`GRANT EXECUTE ON FUNCTION dbos.send_message() TO ${read.name}`))
    expect(summary(await checkConnection({ readUrl: read.url, writeUrl: role.url }))).toEqual([
      'excess-privilege read dbos.send_message() EXECUTE',
      'excess-privilege write dbos.enqueue_workflow() EXECUTE',
    ])
  })

  it('lists a missing privilege and an excess one together', async () => {
    const db = await database(132)
    const write = await db.makeRole('write')
    const role = await db.makeRole('read')
    await db.admin(async (c) => {
      await c.query(`REVOKE SELECT ON dbos.queues FROM ${role.name}`)
      await c.query(`GRANT DELETE ON dbos.streams TO ${role.name}`)
    })
    expect(summary(await checkConnection({ readUrl: role.url, writeUrl: write.url }))).toEqual([
      'missing-privilege read dbos.queues SELECT',
      'excess-privilege read dbos.streams DELETE',
    ])
  })
})

describe('an unreachable database or a wrong password', () => {
  it('gives a clear error that never contains the password or the host', async () => {
    const db = await database(132)
    const role = await db.makeRole('both')
    const wrongPassword = role.url.replace(role.password, 'Zz9-wrong-password-value')
    const report = await checkConnection({ readUrl: null, writeUrl: wrongPassword })
    expect(report.ok).toBe(false)
    expect(report.failures).toHaveLength(1)
    expect(report.failures[0]).toMatchObject({ name: 'unreachable', credential: 'single' })
    expect(report.failures[0]?.message).toMatch(/refused the password/)
    const everything = JSON.stringify(report)
    expect(everything).not.toContain('Zz9-wrong-password-value')
    expect(everything).not.toContain(role.password)
    expect(everything).not.toContain(new URL(role.url).host)
  })

  it('names each unreachable url separately', async () => {
    const closed = 'postgres://nobody:secret-closed-port@127.0.0.1:1/dbos'
    const unresolvable = 'postgres://nobody:secret-no-host@no-such-host.invalid:5432/dbos'
    const report = await checkConnection({ readUrl: closed, writeUrl: unresolvable })
    expect(report.failures.map((f) => [f.name, f.credential])).toEqual([
      ['unreachable', 'read'],
      ['unreachable', 'write'],
    ])
    expect(report.failures[0]?.message).toMatch(/nothing is listening/)
    expect(report.failures[1]?.message).toMatch(/could not be resolved/)
    expect(JSON.stringify(report)).not.toMatch(/secret-closed-port|secret-no-host|no-such-host/)
  })

  it('says when the database named in the url does not exist', async () => {
    const db = await database(132)
    const role = await db.makeRole('both')
    const missing = new URL(role.url)
    missing.pathname = '/no_such_database'
    const report = await checkConnection({ readUrl: null, writeUrl: missing.toString() })
    expect(report.failures[0]?.message).toMatch(/does not exist/)
  })

  it('lists a failure for each credential: the read side and the write side', async () => {
    const db = await database(132)
    const read = await db.makeRole('read')
    const write = await db.makeRole('write')
    await db.admin(async (c) => {
      await c.query(`REVOKE SELECT ON dbos.queues FROM ${read.name}`)
      await c.query(`REVOKE DELETE ON dbos.workflow_output FROM ${write.name}`)
    })
    const report = await checkConnection({ readUrl: read.url, writeUrl: write.url })
    expect(summary(report)).toEqual([
      'missing-privilege read dbos.queues SELECT',
      'missing-privilege write dbos.workflow_output DELETE',
    ])
  })
})

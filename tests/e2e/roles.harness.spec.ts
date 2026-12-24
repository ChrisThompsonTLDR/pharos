import { expect, test } from '@playwright/test'
import { loadStack, query, withClient } from './support.ts'

const stack = loadStack()

for (const f of stack.fixtures) {
  test.describe(`${f.id} roles`, () => {
    test('every connection the UI gets is a non-superuser role with the measured name', async () => {
      const expected: [string, string][] = [
        [f.readOnlyUrl, 'dbosui_ro'],
        [f.writeUrl, 'dbosui_rw'],
        [f.storeUrl, 'dbosui_store'],
      ]
      for (const [url, name] of expected) {
        const [row] = await query<{
          current_user: string
          rolsuper: boolean
          rolcreaterole: boolean
          rolcreatedb: boolean
        }>(
          url,
          `select current_user, r.rolsuper, r.rolcreaterole, r.rolcreatedb from pg_roles r where r.rolname = current_user`,
        )
        expect(row).toEqual({
          current_user: name,
          rolsuper: false,
          rolcreaterole: false,
          rolcreatedb: false,
        })
      }
    })

    test('the read-only role reads workflows and cannot write', async () => {
      const [count] = await query<{ n: string }>(
        f.readOnlyUrl,
        'select count(*) as n from dbos.workflow_status',
      )
      expect(Number(count?.n)).toBeGreaterThan(300)
      await expect(
        withClient(f.readOnlyUrl, (c) =>
          c.query(`delete from dbos.workflow_status where workflow_uuid = 'x'`),
        ),
      ).rejects.toThrow(/read-only transaction/)
      await expect(
        withClient(f.readOnlyUrl, async (c) => {
          await c.query('begin')
          await c.query('set transaction read write')
          await c.query(`delete from dbos.workflow_status where workflow_uuid = 'x'`)
        }),
      ).rejects.toThrow(/permission denied for table workflow_status/)
      await expect(
        withClient(f.readOnlyUrl, (c) => c.query('select * from dbos.event_dispatch_kv')),
      ).rejects.toThrow(/permission denied for table event_dispatch_kv/)
    })

    test('the write role writes the tables the client needs and cannot truncate or read internals', async () => {
      await withClient(f.writeUrl, async (c) => {
        await c.query('begin')
        await c.query(
          `update dbos.application_versions set version_timestamp = version_timestamp where false`,
        )
        await c.query('rollback')
      })
      await expect(
        withClient(f.writeUrl, (c) => c.query('truncate dbos.workflow_status cascade')),
      ).rejects.toThrow(/permission denied for table workflow_status/)
      await expect(
        withClient(f.writeUrl, (c) => c.query('select * from dbos.dbos_migrations')),
      ).rejects.toThrow(/permission denied for table dbos_migrations/)
    })

    test('the store role owns its own database and cannot reach the DBOS database', async () => {
      await withClient(f.storeUrl, async (c) => {
        await c.query('create table harness_probe (id int)')
        await c.query('drop table harness_probe')
      })
      const url = new URL(f.storeUrl)
      url.pathname = `/${f.database}`
      await expect(
        withClient(url.toString(), (c) => c.query('select count(*) from dbos.workflow_status')),
      ).rejects.toThrow(/permission denied/)
    })
  })
}

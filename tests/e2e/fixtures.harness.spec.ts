import { expect, test } from '@playwright/test'
import { loadStack, query } from './support.ts'

const stack = loadStack()
const python = 'orders-py'
const typescript = 'billing-ts'

async function hasColumn(url: string, table: string, column: string): Promise<boolean> {
  const rows = await query<{ n: string }>(
    url,
    `select count(*) as n from information_schema.columns
     where table_schema = 'dbos' and table_name = $1 and column_name = $2`,
    [table, column],
  )
  return Number(rows[0]?.n) === 1
}

for (const f of stack.fixtures) {
  test.describe(`${f.id} fixture data`, () => {
    const ro = f.readOnlyUrl

    test('the system database is at the expected schema version', async () => {
      const [row] = await query<{ version: string }>(ro, 'select version from dbos.dbos_migrations')
      expect(Number(row?.version)).toBe(f.schemaVersion)
    })

    test('every workflow status is present', async () => {
      const rows = await query<{ status: string }>(
        ro,
        'select distinct status from dbos.workflow_status',
      )
      const present = rows.map((r) => r.status).sort()
      const expected = [
        'CANCELLED',
        'DELAYED',
        'ENQUEUED',
        'ERROR',
        'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
        'PENDING',
        'SUCCESS',
        ...(f.schemaVersion >= 132 ? ['SUSPENDED'] : []),
      ].sort()
      expect(present).toEqual(expected)
    })

    test('two applications, several queues and one schedule per language', async () => {
      const apps = await query<{ application_name: string }>(
        ro,
        'select distinct application_name from dbos.workflow_status where application_name is not null order by 1',
      )
      expect(apps.map((a) => a.application_name)).toEqual([typescript, python])
      const queues = await query<{ name: string }>(ro, 'select name from dbos.queues order by 1')
      expect(queues.map((q) => q.name)).toEqual(
        expect.arrayContaining([
          'py-bulk',
          'py-orders',
          'py-reports',
          'ts-bulk',
          'ts-orders',
          'ts-reports',
        ]),
      )
      const schedules = await query<{ schedule_name: string; application_name: string }>(
        ro,
        'select schedule_name, application_name from dbos.workflow_schedules order by 1',
      )
      expect(schedules).toEqual([
        { schedule_name: 'billing-nightly-report', application_name: typescript },
        { schedule_name: 'orders-nightly-report', application_name: python },
      ])
    })

    for (const app of [python, typescript]) {
      test(`${app}: failed step, children, fork, 5,000 steps and a payload over 256 KiB`, async () => {
        const [failed] = await query<{ n: string }>(
          ro,
          `select count(*) as n from dbos.workflow_status w join dbos.operation_outputs o on o.workflow_uuid = w.workflow_uuid
           where w.application_name = $1 and w.name = 'fails_at_step' and w.status = 'ERROR' and o.error is not null`,
          [app],
        )
        expect(Number(failed?.n)).toBeGreaterThanOrEqual(1)

        const [children] = await query<{ n: string }>(
          ro,
          `select max(c) as n from (select count(*) as c from dbos.workflow_status where application_name = $1 and parent_workflow_id is not null group by parent_workflow_id) t`,
          [app],
        )
        expect(Number(children?.n)).toBeGreaterThanOrEqual(300)

        const [forked] = await query<{ n: string }>(
          ro,
          'select count(*) as n from dbos.workflow_status where application_name = $1 and forked_from is not null',
          [app],
        )
        expect(Number(forked?.n)).toBeGreaterThanOrEqual(1)

        const [steps] = await query<{ n: string }>(
          ro,
          `select count(*) as n from dbos.operation_outputs o join dbos.workflow_status w on w.workflow_uuid = o.workflow_uuid
           where w.application_name = $1 and w.name = 'long_running_steps'`,
          [app],
        )
        expect(Number(steps?.n)).toBeGreaterThanOrEqual(5000)

        const split = await hasColumn(ro, 'workflow_input', 'inputs')
        const [big] = await query<{ bytes: string }>(
          ro,
          split
            ? `select max(octet_length(coalesce(i.inputs, w.inputs))) as bytes
               from dbos.workflow_status w left join dbos.workflow_input i on i.workflow_uuid = w.workflow_uuid
               where w.application_name = $1 and w.name = 'large_payload'`
            : `select max(octet_length(w.inputs)) as bytes
               from dbos.workflow_status w
               where w.application_name = $1 and w.name = 'large_payload'`,
          [app],
        )
        expect(Number(big?.bytes)).toBeGreaterThan(256 * 1024)
      })
    }

    test('events, event history, streams and notifications exist for both languages', async () => {
      for (const app of [python, typescript]) {
        const [events] = await query<{ n: string }>(
          ro,
          `select count(*) as n from dbos.workflow_events e join dbos.workflow_status w on w.workflow_uuid = e.workflow_uuid where w.application_name = $1`,
          [app],
        )
        expect(Number(events?.n)).toBeGreaterThanOrEqual(1)
        const [history] = await query<{ n: string }>(
          ro,
          `select count(*) as n from dbos.workflow_events_history e join dbos.workflow_status w on w.workflow_uuid = e.workflow_uuid where w.application_name = $1`,
          [app],
        )
        expect(Number(history?.n)).toBeGreaterThanOrEqual(2)
        const [streams] = await query<{ n: string }>(
          ro,
          `select count(*) as n from dbos.streams s join dbos.workflow_status w on w.workflow_uuid = s.workflow_uuid where w.application_name = $1`,
          [app],
        )
        expect(Number(streams?.n)).toBeGreaterThanOrEqual(3)
        const [messages] = await query<{ n: string }>(
          ro,
          `select count(*) as n from dbos.notifications n join dbos.workflow_status w on w.workflow_uuid = n.destination_uuid where w.application_name = $1`,
          [app],
        )
        expect(Number(messages?.n)).toBeGreaterThanOrEqual(1)
      }
    })

    test('the Python application stored a pickle payload', async () => {
      const tagged = await hasColumn(ro, 'workflow_status', 'serialization')
      const [row] = await query<{ n: string }>(
        ro,
        `select count(*) as n from dbos.workflow_status w
         where w.application_name = $1 and w.name = 'pickled_payload' and w.status = 'SUCCESS'
           and ${tagged ? `w.serialization = 'py_pickle'` : `w.inputs like 'gAS%'`}`,
        [python],
      )
      expect(Number(row?.n)).toBe(1)
    })
  })
}

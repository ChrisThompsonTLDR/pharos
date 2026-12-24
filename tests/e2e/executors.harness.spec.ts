import { expect, test } from '@playwright/test'
import { DBOSClient as ClientV4 } from 'dbos-sdk-v4'
import { DBOSClient as ClientV5 } from 'dbos-sdk-v5-6'
import { loadStack, pollStatus, query } from './support.ts'

const stack = loadStack()

test('a workflow enqueued for an application version no executor runs stays enqueued', async () => {
  for (const f of stack.fixtures) {
    const rows = await query<{ status: string; application_version: string }>(
      f.readOnlyUrl,
      `select status, application_version from dbos.workflow_status where queue_name = 'unserved'`,
    )
    expect(rows.length).toBe(2)
    for (const r of rows) {
      expect(r.status).toBe('ENQUEUED')
      expect(r.application_version).toBe('unsupported-executor-version')
    }
  }
})

for (const f of stack.fixtures) {
  test.describe(`${f.id} executors`, () => {
    test.skip(!stack.executors, 'FIXTURE_EXECUTORS=none: no executor is running')

    async function withClient<T>(work: (c: any) => Promise<T>): Promise<T> {
      const create = f.typescriptSdk.startsWith('4.') ? ClientV4.create : ClientV5.create
      const client: any = await create({ systemDatabaseUrl: f.writeUrl })
      try {
        return await work(client)
      } finally {
        await client.destroy()
      }
    }

    test('a TypeScript workflow enqueued through the write role runs to completion', async () => {
      const id = `harness-ts-${f.id}-${Date.now()}`
      await withClient((c) =>
        c.enqueue(
          {
            workflowName: 'process_order',
            queueName: 'ts-orders',
            workflowID: id,
            appVersion: f.typescriptApp.version,
          },
          21,
        ),
      )
      expect(await pollStatus(f, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
    })

    test('a Python workflow enqueued through the write role runs to completion', async () => {
      const id = `harness-py-${f.id}-${Date.now()}`
      await withClient((c) =>
        c.enqueuePortable(
          {
            workflowName: 'process_order',
            queueName: 'py-orders',
            workflowID: id,
            appVersion: f.pythonApp.version,
          },
          [22],
        ),
      )
      expect(await pollStatus(f, id, 'SUCCESS', 60_000)).toBe('SUCCESS')
    })

    test('a forked TypeScript workflow runs on the live executor', async () => {
      const [first] = await query<{ workflow_uuid: string }>(
        f.readOnlyUrl,
        `select workflow_uuid from dbos.workflow_status where application_name = $1 and name = 'process_order' and queue_name is null and status = 'SUCCESS' order by created_at limit 1`,
        [f.typescriptApp.name],
      )
      const newId = `harness-fork-${f.id}-${Date.now()}`
      await withClient((c) =>
        c.forkWorkflow(first?.workflow_uuid, 2, {
          newWorkflowID: newId,
          queueName: 'ts-orders',
          applicationVersion: f.typescriptApp.version,
        }),
      )
      expect(await pollStatus(f, newId, 'SUCCESS', 60_000)).toBe('SUCCESS')
    })
  })
}

for (const f of stack.fixtures) {
  test.describe(`${f.id} without an executor`, () => {
    test.skip(stack.executors, 'only meaningful when FIXTURE_EXECUTORS=none')

    test('a workflow enqueued for the application version stays enqueued', async () => {
      const create = f.typescriptSdk.startsWith('4.') ? ClientV4.create : ClientV5.create
      const client: any = await create({ systemDatabaseUrl: f.writeUrl })
      const id = `harness-idle-${f.id}-${Date.now()}`
      try {
        await client.enqueue(
          {
            workflowName: 'process_order',
            queueName: 'ts-orders',
            workflowID: id,
            appVersion: f.typescriptApp.version,
          },
          23,
        )
      } finally {
        await client.destroy()
      }
      expect(await pollStatus(f, id, 'SUCCESS', 10_000)).toBe('ENQUEUED')
    })
  })
}

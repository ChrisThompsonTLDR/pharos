import type { BulkClientAction, ClientSettings } from '../../src/server/actions/client'
import * as clientModule from '../../src/server/actions/client'

export type ClientApi = typeof clientModule

export type WriteAction = {
  fn: string
  seed: { status: string; steps: number; queue?: true; schedule?: 'ACTIVE' | 'PAUSED' }
  key: { table: string; privilege: 'INSERT' | 'UPDATE' | 'DELETE' }
  run: (api: ClientApi, url: string, id: string, settings: ClientSettings) => Promise<unknown>
}

async function bulkRun(
  api: ClientApi,
  action: BulkClientAction,
  url: string,
  id: string,
  settings: ClientSettings,
): Promise<void> {
  const results: clientModule.BulkItemResult[] = []
  await api.bulkThroughClient(
    url,
    {
      action,
      workflowIds: [id],
      verify: async (ids) => ids.map(() => null),
      shouldStop: () => false,
    },
    settings,
    (_id, result) => {
      results.push(result)
      return true
    },
  )
  const [only] = results
  if (only === undefined) {
    throw new Error('the bulk client reported no outcome')
  }
  if (only.kind === 'failed') {
    throw only.error
  }
  if (only.kind === 'skipped') {
    throw new Error(`the bulk client skipped the workflow: ${only.reason}`)
  }
}

// The key grant of each action is the one whose removal makes it fail with permission denied; the
// full matrix of every action against every privilege was measured on schema 132.
const backfillStart = new Date(1_800_000_000_000)

export const writeActions: Record<string, WriteAction> = {
  cancel: {
    fn: 'cancelThroughClient',
    seed: { status: 'PENDING', steps: 1 },
    key: { table: 'workflow_status', privilege: 'UPDATE' },
    run: (api, url, id, settings) =>
      api.cancelThroughClient(url, { workflowId: id, cancelChildren: false }, settings),
  },
  resume: {
    fn: 'resumeThroughClient',
    seed: { status: 'CANCELLED', steps: 2 },
    key: { table: 'workflow_status', privilege: 'UPDATE' },
    run: (api, url, id, settings) => api.resumeThroughClient(url, { workflowId: id }, settings),
  },
  bulkCancel: {
    fn: 'bulkThroughClient',
    seed: { status: 'PENDING', steps: 1 },
    key: { table: 'workflow_status', privilege: 'UPDATE' },
    run: (api, url, id, settings) => bulkRun(api, 'cancel', url, id, settings),
  },
  bulkResume: {
    fn: 'bulkThroughClient',
    seed: { status: 'CANCELLED', steps: 2 },
    key: { table: 'workflow_status', privilege: 'UPDATE' },
    run: (api, url, id, settings) => bulkRun(api, 'resume', url, id, settings),
  },
  bulkDelete: {
    fn: 'bulkThroughClient',
    seed: { status: 'SUCCESS', steps: 2 },
    key: { table: 'workflow_status', privilege: 'DELETE' },
    run: (api, url, id, settings) => bulkRun(api, 'delete', url, id, settings),
  },
  rewind: {
    fn: 'rewindThroughClient',
    seed: { status: 'SUCCESS', steps: 3 },
    key: { table: 'operation_outputs', privilege: 'DELETE' },
    run: (api, url, id, settings) =>
      api.rewindThroughClient(url, { workflowId: id, startStep: 1 }, settings),
  },
  fork: {
    fn: 'forkThroughClient',
    seed: { status: 'SUCCESS', steps: 3 },
    key: { table: 'operation_outputs', privilege: 'INSERT' },
    run: (api, url, id, settings) =>
      api.forkThroughClient(
        url,
        { workflowId: id, startStep: 1, newWorkflowId: `${id}-forked` },
        settings,
      ),
  },
  delete: {
    fn: 'deleteThroughClient',
    seed: { status: 'SUCCESS', steps: 2 },
    key: { table: 'workflow_status', privilege: 'DELETE' },
    run: (api, url, id, settings) =>
      api.deleteThroughClient(url, { workflowId: id, deleteChildren: false }, settings),
  },
  enqueue: {
    fn: 'enqueueThroughClient',
    seed: { status: 'SUCCESS', steps: 0 },
    key: { table: 'workflow_input', privilege: 'INSERT' },
    run: (api, url, id, settings) =>
      api.enqueueThroughClient(
        url,
        {
          workflowId: `${id}-enqueued`,
          workflowName: 'contract_flow',
          queueName: 'contract-queue',
          positional: [1],
        },
        settings,
      ),
  },
  send: {
    fn: 'sendThroughClient',
    seed: { status: 'PENDING', steps: 0 },
    key: { table: 'notifications', privilege: 'INSERT' },
    run: (api, url, id, settings) =>
      api.sendThroughClient(
        url,
        {
          destinationId: id,
          topic: 'contract',
          message: { hello: 'world' },
          idempotencyKey: `${id}-key`,
        },
        settings,
      ),
  },
  registerQueue: {
    fn: 'registerQueueThroughClient',
    seed: { status: 'SUCCESS', steps: 0 },
    key: { table: 'queues', privilege: 'INSERT' },
    run: (api, url, id, settings) =>
      api.registerQueueThroughClient(
        url,
        { name: `${id}-q`, parameters: { concurrency: 3 } },
        settings,
      ),
  },
  deleteQueue: {
    fn: 'deleteQueueThroughClient',
    seed: { status: 'SUCCESS', steps: 0, queue: true },
    key: { table: 'queues', privilege: 'DELETE' },
    run: (api, url, id, settings) =>
      api.deleteQueueThroughClient(url, { name: `${id}-q` }, settings),
  },
  createSchedule: {
    fn: 'createScheduleThroughClient',
    seed: { status: 'SUCCESS', steps: 0 },
    key: { table: 'workflow_schedules', privilege: 'INSERT' },
    run: (api, url, id, settings) =>
      api.createScheduleThroughClient(
        url,
        {
          name: `${id}-s`,
          workflowName: 'contract_flow',
          application: 'contract',
          schedule: '0 3 * * *',
          context: { audience: 'ops' },
          automaticBackfill: false,
        },
        settings,
      ),
  },
  pauseSchedule: {
    fn: 'pauseScheduleThroughClient',
    seed: { status: 'SUCCESS', steps: 0, schedule: 'ACTIVE' },
    key: { table: 'workflow_schedules', privilege: 'UPDATE' },
    run: (api, url, id, settings) =>
      api.pauseScheduleThroughClient(url, { name: `${id}-s` }, settings),
  },
  resumeSchedule: {
    fn: 'resumeScheduleThroughClient',
    seed: { status: 'SUCCESS', steps: 0, schedule: 'PAUSED' },
    key: { table: 'workflow_schedules', privilege: 'UPDATE' },
    run: (api, url, id, settings) =>
      api.resumeScheduleThroughClient(url, { name: `${id}-s` }, settings),
  },
  deleteSchedule: {
    fn: 'deleteScheduleThroughClient',
    seed: { status: 'SUCCESS', steps: 0, schedule: 'ACTIVE' },
    key: { table: 'workflow_schedules', privilege: 'DELETE' },
    run: (api, url, id, settings) =>
      api.deleteScheduleThroughClient(url, { name: `${id}-s` }, settings),
  },
  updateSchedule: {
    fn: 'updateScheduleThroughClient',
    seed: { status: 'SUCCESS', steps: 0, schedule: 'ACTIVE' },
    key: { table: 'workflow_schedules', privilege: 'UPDATE' },
    run: (api, url, id, settings) =>
      api.updateScheduleThroughClient(url, { name: `${id}-s`, schedule: '0 4 * * *' }, settings),
  },
  triggerSchedule: {
    fn: 'triggerScheduleThroughClient',
    seed: { status: 'SUCCESS', steps: 0, schedule: 'ACTIVE' },
    key: { table: 'workflow_status', privilege: 'UPDATE' },
    run: (api, url, id, settings) =>
      api.triggerScheduleThroughClient(url, { name: `${id}-s` }, settings),
  },
  backfillSchedule: {
    fn: 'backfillScheduleThroughClient',
    seed: { status: 'SUCCESS', steps: 0, schedule: 'ACTIVE' },
    key: { table: 'workflow_input', privilege: 'INSERT' },
    run: (api, url, id, settings) =>
      api.backfillScheduleThroughClient(
        url,
        {
          name: `${id}-s`,
          start: backfillStart,
          end: new Date(backfillStart.getTime() + 3 * 86_400_000),
        },
        settings,
      ),
  },
}

// An export of src/server/actions/client.ts that the write suite does not run must be listed here
// with the reason.
// bulkCancel, bulkResume and bulkDelete run the same client calls as cancel, resume and delete (one workflow
// at a time inside one client), so each has its own key grant case here.
export const unexercisedClientExports: Record<string, string> = {
  cronProblem: 'a pure function that validates a cron expression; it never touches a database',
  countScheduleTicks:
    'a pure function that counts cron ticks between two dates; it never touches a database',
  ScheduleTickError: 'an error class thrown by countScheduleTicks, not an action',
  batchDeadlineMs:
    'a pure function that derives the deadline of a bulk batch from its number of calls; it never touches a database',
  bulkThroughClientWith:
    'the body of bulkThroughClient with an injectable client, which the suite runs through bulkThroughClient for cancel, resume and delete; src/server/actions/client.test.ts runs it against a fake client',
  singleCallThroughClient:
    'the body of every single-action function in this list, with an injectable client, which the suite runs through cancel, delete, resume, rewind, fork, enqueue, send and the queue and schedule actions; src/server/actions/client.test.ts runs it against a fake client',
  registerOnClient:
    'the body of registerQueueThroughClient, which the suite runs and checks for compare-and-refuse behavior',
}

export function exportedActions(): string[] {
  return Object.entries(clientModule)
    .filter(([, value]) => typeof value === 'function')
    .map(([name]) => name)
    .sort()
}

export function recordActions(): { api: ClientApi; calls: Set<string> } {
  const calls = new Set<string>()
  const api = new Proxy(clientModule, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if (typeof value !== 'function' || typeof key !== 'string') {
        return value
      }
      return (...args: unknown[]) => {
        calls.add(key)
        return (value as (...a: unknown[]) => unknown)(...args)
      }
    },
  }) as ClientApi
  return { api, calls }
}

export function assertEveryActionCalled(calls: ReadonlySet<string>): void {
  const missing = exportedActions().filter(
    (name) => !calls.has(name) && unexercisedClientExports[name] === undefined,
  )
  if (missing.length > 0) {
    throw new Error(
      `src/server/actions/client.ts exports ${missing.join(', ')}, which tests/store/write-contract.test.ts did not run. Add the action to writeActions in tests/store/write-contract-actions.ts (with its key grant), or list it in unexercisedClientExports with the reason; see "Adding a schema version to the window" in README.md.`,
    )
  }
}

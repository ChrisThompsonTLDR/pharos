import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { readQueues, readQueueWaiting } from '../../src/server/dbos/read'
import { closeReadPools } from '../../src/server/dbos/session'
import { createDbosDatabase, type DbosDatabase, insertQueues, insertWorkflows } from './dbos'

const settings = { statementTimeoutMs: 10_000, poolSize: 5 }
const databases: DbosDatabase[] = []

afterAll(async () => {
  await closeReadPools()
  await Promise.all(databases.map((db) => db.drop()))
})

async function fresh(): Promise<{ db: DbosDatabase; url: string }> {
  const db = await createDbosDatabase(132, { workflowTables: true, queueTable: true })
  databases.push(db)
  return { db, url: (await db.makeRole('read')).url }
}

const active = (queue: string, status: string, count: number) =>
  Array.from({ length: count }, () => ({
    id: randomUUID(),
    createdAt: Date.now(),
    status,
    queue,
  }))

describe('the queue list when there are more queues than it reads settings for', () => {
  it('still shows the stored settings of a registered queue that has active workflows beyond the first page', async () => {
    const { db, url } = await fresh()
    await db.admin(async (client) => {
      await insertQueues(client, [
        { name: 'qa' },
        { name: 'qb' },
        { name: 'qc' },
        { name: 'qd', concurrency: 7, application: 'shop' },
      ])
      await insertWorkflows(client, [
        ...active('qd', 'ENQUEUED', 2),
        ...active('qd', 'PENDING', 1),
        ...active('zz-unserved', 'ENQUEUED', 1),
      ])
    })
    const list = await readQueues(url, settings, { queues: 2, depthScan: 100 })
    expect(list.capped).toBe(true)
    const byName = Object.fromEntries(list.queues.map((queue) => [queue.name, queue]))
    expect(Object.keys(byName).sort()).toEqual(['qa', 'qb', 'qd', 'zz-unserved'])
    expect(byName.qd).toMatchObject({
      registered: true,
      unverified: false,
      concurrency: 7,
      application: 'shop',
      enqueued: 2,
      pending: 1,
    })
    expect(byName['zz-unserved']).toMatchObject({
      registered: false,
      unverified: false,
      enqueued: 1,
    })
  })

  it('marks a name whose row it could not look up as unverified, never as unregistered', async () => {
    const { db, url } = await fresh()
    await db.admin(async (client) => {
      await insertQueues(client, [{ name: 'qa' }, { name: 'qb' }, { name: 'qc' }])
      await insertWorkflows(client, [
        ...active('m1', 'ENQUEUED', 1),
        ...active('m2', 'ENQUEUED', 1),
        ...active('m3', 'ENQUEUED', 1),
      ])
    })
    const list = await readQueues(url, settings, { queues: 2, depthScan: 100 })
    const byName = Object.fromEntries(list.queues.map((queue) => [queue.name, queue]))
    expect(byName.m1).toMatchObject({ registered: false, unverified: false })
    expect(byName.m2).toMatchObject({ registered: false, unverified: false })
    expect(byName.m3).toMatchObject({ registered: false, unverified: true })
  })

  it('treats a depth-only name as not registered when every queue row fit in the first page', async () => {
    const { db, url } = await fresh()
    await db.admin(async (client) => {
      await insertQueues(client, [{ name: 'qa' }])
      await insertWorkflows(client, active('m1', 'ENQUEUED', 1))
    })
    const list = await readQueues(url, settings, { queues: 2, depthScan: 100 })
    expect(list.capped).toBe(false)
    expect(list.queues.find((queue) => queue.name === 'm1')).toMatchObject({
      registered: false,
      unverified: false,
    })
  })
})

describe('the depth scan cap', () => {
  it('flags every count as a lower bound when the scan reached the cap, and not before', async () => {
    const { db, url } = await fresh()
    await db.admin(async (client) => {
      await insertQueues(client, [{ name: 'qa' }])
      await insertWorkflows(client, [...active('qa', 'ENQUEUED', 4), ...active('qa', 'PENDING', 1)])
    })
    const atCap = await readQueues(url, settings, { queues: 10, depthScan: 5 })
    expect(atCap.depthCapped).toBe(false)
    expect(atCap.queues[0]).toMatchObject({ enqueued: 4, pending: 1 })
    const past = await readQueues(url, settings, { queues: 10, depthScan: 3 })
    expect(past.depthCapped).toBe(true)
    const [only] = past.queues
    expect((only?.enqueued ?? 0) + (only?.pending ?? 0)).toBe(4)
  })
})

describe('the count of workflows waiting on one queue', () => {
  it('stops counting one past the cap and says so', async () => {
    const { db, url } = await fresh()
    await db.admin(async (client) => {
      await insertQueues(client, [{ name: 'qa' }])
      await insertWorkflows(client, [...active('qa', 'ENQUEUED', 4), ...active('qa', 'PENDING', 1)])
    })
    const exact = await readQueueWaiting(url, 'qa', settings, 5)
    expect(exact).toMatchObject({ enqueued: 4, pending: 1, capped: false, registered: true })
    const cut = await readQueueWaiting(url, 'qa', settings, 3)
    expect(cut.capped).toBe(true)
    expect(cut.enqueued + cut.pending).toBe(4)
  })
})

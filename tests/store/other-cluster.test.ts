import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { checkConnection } from '../../src/server/dbos/check'
import { createDbosDatabase, type DbosDatabase } from './dbos'

const created: DbosDatabase[] = []

afterAll(async () => {
  await Promise.all(created.map((made) => made.drop()))
}, 240_000)

describe('a write url on another Postgres cluster', () => {
  it('is refused even when the database has the same name and the same schema version', async () => {
    const name = `dbos_ui_test_${randomUUID().replaceAll('-', '')}`
    const first = await createDbosDatabase(132, { name })
    const second = await createDbosDatabase(132, { name, cluster: 'PHAROS_TEST_OTHER_PG_URL' })
    created.push(first, second)
    const read = await first.makeRole('read')
    const sameCluster = await first.makeRole('write')
    const otherCluster = await second.makeRole('write')

    expect((await checkConnection({ readUrl: read.url, writeUrl: sameCluster.url })).ok).toBe(true)

    const report = await checkConnection({ readUrl: read.url, writeUrl: otherCluster.url })
    expect(report.ok).toBe(false)
    expect(report.failures).toHaveLength(1)
    expect(report.failures[0]).toMatchObject({ name: 'different-database', credential: 'write' })
    expect(report.failures[0]?.message).toMatch(/^the write URL does not reach the same database/)
    expect(report.failures[0]?.message).toContain('Postgres cluster')
  })
})

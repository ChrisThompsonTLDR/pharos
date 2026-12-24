import { describe, expect, it } from 'vitest'
import { checkConnection } from '../../src/server/dbos/check'
import { createDbosDatabase } from './dbos'
import { type Cluster, query } from './postgres'

function expectedMajor(name: string): number {
  const value = process.env[name]
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new Error(
      `${name} must be the Postgres major this job runs; scripts/run-store-tests.sh sets it`,
    )
  }
  return Number(value)
}

async function serverMajor(cluster: Cluster | 'PHAROS_TEST_OLD_PG_URL'): Promise<number> {
  const url = process.env[cluster]
  if (url === undefined || url === '') throw new Error(`${cluster} must be set`)
  const rows = await query<{ n: string }>(url, "SELECT current_setting('server_version_num') AS n")
  return Math.floor(Number(rows[0]?.n) / 10000)
}

describe('the Postgres versions of this job', () => {
  it('runs the store on the stated major', async () => {
    expect(await serverMajor('PHAROS_TEST_PG_URL')).toBe(
      expectedMajor('PHAROS_TEST_STORE_PG_MAJOR'),
    )
  })

  it('runs the DBOS databases, and the second cluster, on the stated major', async () => {
    const major = expectedMajor('PHAROS_TEST_DBOS_PG_MAJOR')
    expect(await serverMajor('PHAROS_TEST_DBOS_PG_URL')).toBe(major)
    expect(await serverMajor('PHAROS_TEST_OTHER_PG_URL')).toBe(major)
  })

  it('keeps a Postgres 14 server for the refusal test', async () => {
    expect(await serverMajor('PHAROS_TEST_OLD_PG_URL')).toBe(14)
  })

  it('accepts a DBOS database on its major, whatever major the store runs on', async () => {
    const major = expectedMajor('PHAROS_TEST_DBOS_PG_MAJOR')
    const dbos = await createDbosDatabase(132)
    try {
      const read = await dbos.makeRole('read')
      const write = await dbos.makeRole('write')
      const report = await checkConnection({ readUrl: read.url, writeUrl: write.url })
      expect(report.failures).toEqual([])
      expect(report.ok).toBe(true)
      expect(report.postgresVersions.map((v) => v.version.split('.')[0])).toEqual([
        String(major),
        String(major),
      ])
    } finally {
      await dbos.drop()
    }
  })
})

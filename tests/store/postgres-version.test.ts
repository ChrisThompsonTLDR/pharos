import { describe, expect, it } from 'vitest'
import { checkConnection } from '../../src/server/dbos/check'

function oldServerUrl(): string {
  const value = process.env.PHAROS_TEST_OLD_PG_URL
  if (value === undefined || value === '') {
    throw new Error(
      'PHAROS_TEST_OLD_PG_URL must point at a Postgres 14 server; scripts/run-store-tests.sh starts one',
    )
  }
  return value
}

describe('the Postgres version window', () => {
  it('refuses a Postgres 14 server with its version and the supported range, and checks nothing else', async () => {
    const url = oldServerUrl()
    const report = await checkConnection({ readUrl: url, writeUrl: url })
    expect(report.ok).toBe(false)
    expect(report.failures).toHaveLength(2)
    for (const failure of report.failures) {
      expect(failure.name).toBe('unsupported-postgres-version')
      expect(failure.message).toMatch(
        /^unsupported Postgres version 14\.\d+ \(supported 15 to 19\)$/,
      )
    }
    expect(report.failures.map((f) => f.credential)).toEqual(['read', 'write'])
    expect(report.schemaVersion).toBeNull()
  })

  it('accepts the Postgres version of the test server', async () => {
    const value = process.env.PHAROS_TEST_PG_URL
    if (value === undefined || value === '') {
      throw new Error('PHAROS_TEST_PG_URL must be set')
    }
    const report = await checkConnection({ readUrl: null, writeUrl: value })
    expect(report.postgresVersions).toHaveLength(1)
    expect(report.failures.map((f) => f.name)).not.toContain('unsupported-postgres-version')
  })
})

import { describe, expect, it } from 'vitest'
import { migrationsOutOfOrder } from './check-migration-order.ts'

const base = [
  'migrations/1795250000000_audit-log.sql',
  'migrations/1795270000000_audit-trigger-once.sql',
]

describe('a migration a branch adds', () => {
  it('may sort after every migration on the base branch', () => {
    expect(migrationsOutOfOrder(base, ['migrations/1795280000000_new.sql'])).toEqual([])
    expect(migrationsOutOfOrder(base, [])).toEqual([])
  })

  it('is refused when it sorts before the newest one on the base, which the migration runner would reject', () => {
    const problems = migrationsOutOfOrder(base, ['migrations/1795260000000_older.sql'])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('1795270000000_audit-trigger-once.sql')
  })

  it('is refused when it ties with the newest one by timestamp and sorts before it by name', () => {
    expect(
      migrationsOutOfOrder(base, ['migrations/1795270000000_audit-log-skipped.sql']),
    ).toHaveLength(1)
  })

  it('does not count the files the branch adds as the base', () => {
    const withAdded = [...base, 'migrations/1795280000000_new.sql']
    expect(migrationsOutOfOrder(withAdded, ['migrations/1795280000000_new.sql'])).toEqual([])
  })
})

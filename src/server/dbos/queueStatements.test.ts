import { describe, expect, it } from 'vitest'
import {
  queueConfigQuery,
  queueDepthQuery,
  queueDepthScanCap,
  queuesByNameQuery,
  queuesQuery,
  queueWaitingQuery,
} from './statements'

describe('the queue statements', () => {
  it('read the configuration with a limit and the columns the screen shows, ordered by name', () => {
    const query = queuesQuery(1001)
    expect(query.values).toEqual([1001])
    expect(query.statement.text).toMatch(/FROM dbos\.queues/)
    expect(query.statement.text).toMatch(/ORDER BY name\s+LIMIT \$1/)
    for (const column of [
      'concurrency',
      'worker_concurrency',
      'rate_limit_max',
      'rate_limit_period_sec',
      'partition_queue',
      'partition_concurrency',
      'partition_worker_concurrency',
      'partition_rate_limit_max',
      'partition_rate_limit_period_sec',
      'polling_interval_sec',
      'application_name',
    ]) {
      expect(query.statement.text).toContain(column)
    }
  })

  it('read one queue by name with the same columns', () => {
    const query = queueConfigQuery('orders')
    expect(query.values).toEqual(['orders'])
    expect(query.statement.text).toMatch(/WHERE name = \$1/)
    expect(query.statement.text).toContain('application_name')
  })

  it('count active workflows over a bounded scan of enqueued and pending rows only', () => {
    const query = queueDepthQuery()
    expect(query.values).toEqual([queueDepthScanCap + 1])
    expect(query.statement.text).toMatch(/status IN \('ENQUEUED', 'PENDING'\)/)
    expect(query.statement.text).toMatch(/queue_name IS NOT NULL\s+LIMIT \$1/)
    expect(query.statement.text).toMatch(/GROUP BY queue_name, status/)
  })

  it('count the workflows waiting on one queue over a bounded scan', () => {
    const query = queueWaitingQuery('orders', 10_000)
    expect(query.values).toEqual(['orders', 10_001])
    expect(query.statement.text).toMatch(/WHERE queue_name = \$1/)
    expect(query.statement.text).toMatch(/status IN \('ENQUEUED', 'PENDING'\)/)
    expect(query.statement.text).toMatch(/LIMIT \$2/)
  })

  it('read the settings of the named queues over a bound', () => {
    const query = queuesByNameQuery(['a', 'b'], 7)
    expect(query.values).toEqual([['a', 'b'], 7])
    expect(query.statement.text).toMatch(
      /WHERE name = ANY\(\$1::text\[\]\)\s+ORDER BY name\s+LIMIT \$2/,
    )
  })

  it('take the depth scan cap as an argument', () => {
    expect(queueDepthQuery(5).values).toEqual([6])
    expect(() => queueDepthQuery(0)).toThrow(RangeError)
  })

  it('refuse a bound that is not a positive whole number', () => {
    expect(() => queuesQuery(0)).toThrow(RangeError)
    expect(() => queueWaitingQuery('orders', 1.5)).toThrow(RangeError)
  })
})

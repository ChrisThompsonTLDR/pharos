import { TimeMatcher } from '@dbos-inc/dbos-sdk/internal/scheduler/crontab'
import { describe, expect, it } from 'vitest'
import { countScheduleTicks } from '../../src/server/actions/client'

describe('the backfill counter against an independent walk of the SDK matcher', () => {
  it.each([
    ['30 2 * * *', 'America/New_York', 89],
    ['0 1 * * *', 'Europe/London', 89],
    ['0 3 * * *', 'UTC', 90],
    ['0 0 1-7 * 1', 'UTC', 3],
  ])('counts %s in %s as %i runs across a DST change', (cron, timezone, expected) => {
    const start = Date.UTC(2026, 0, 1)
    const end = Date.UTC(2026, 3, 1)
    const matcher = new TimeMatcher(cron, timezone)
    let independent = 0
    for (let t = start + 60_000; t < end; t += 60_000) {
      if (matcher.match(t)) independent += 1
    }
    expect(independent).toBe(expected)
    expect(
      countScheduleTicks({ cron, timezone, start: new Date(start), end: new Date(end) }, 1000),
    ).toEqual({ count: expected, capped: false })
  })
})

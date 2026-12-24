import { describe, expect, it } from 'vitest'
import { countScheduleTicks, ScheduleTickError } from './client'

const day = (n: number) => new Date(Date.UTC(2026, 0, n))

describe('counting the runs a backfill would enqueue', () => {
  it('counts one run per tick after the start and before the end', () => {
    expect(
      countScheduleTicks({ cron: '0 3 * * *', timezone: 'UTC', start: day(1), end: day(11) }, 1000),
    ).toEqual({ count: 10, capped: false })
  })

  it('counts a tick exactly at the start out and a tick exactly at the end out', () => {
    const start = new Date(Date.UTC(2026, 0, 2, 3, 0, 0))
    const end = new Date(Date.UTC(2026, 0, 4, 3, 0, 0))
    expect(countScheduleTicks({ cron: '0 3 * * *', timezone: 'UTC', start, end }, 1000)).toEqual({
      count: 1,
      capped: false,
    })
  })

  it('counts nothing for a range with no tick', () => {
    expect(
      countScheduleTicks(
        {
          cron: '0 3 * * *',
          timezone: 'UTC',
          start: new Date(Date.UTC(2026, 0, 1, 4)),
          end: new Date(Date.UTC(2026, 0, 1, 20)),
        },
        1000,
      ),
    ).toEqual({ count: 0, capped: false })
  })

  it('stops at the cap and says it did', () => {
    expect(
      countScheduleTicks({ cron: '* * * * *', timezone: 'UTC', start: day(1), end: day(31) }, 50),
    ).toEqual({ count: 50, capped: true })
  })

  it('reads a seconds field and a timezone as the DBOS scheduler does', () => {
    expect(
      countScheduleTicks(
        {
          cron: '*/30 * * * * *',
          timezone: 'UTC',
          start: day(1),
          end: new Date(Date.UTC(2026, 0, 1, 0, 1, 1)),
        },
        1000,
      ),
    ).toEqual({ count: 2, capped: false })
    const zoned = countScheduleTicks(
      { cron: '30 2 * * *', timezone: 'America/New_York', start: day(1), end: day(1 + 90) },
      1000,
    )
    expect(zoned.capped).toBe(false)
  })

  it('counts the way DBOS does for a day-of-month and a weekday together', () => {
    const both = countScheduleTicks(
      { cron: '0 0 1-7 * 1', timezone: 'UTC', start: day(1), end: new Date(Date.UTC(2026, 3, 1)) },
      1000,
    )
    expect(both).toEqual({ count: 3, capped: false })
  })

  it('refuses an expression DBOS itself rejects, with the cause', () => {
    expect(() =>
      countScheduleTicks({ cron: 'not a cron', timezone: 'UTC', start: day(1), end: day(2) }, 10),
    ).toThrow(ScheduleTickError)
    expect(() =>
      countScheduleTicks({ cron: 'not a cron', timezone: 'UTC', start: day(1), end: day(2) }, 10),
    ).toThrow(/could not be counted/)
  })

  it('refuses a timezone DBOS does not know', () => {
    expect(() =>
      countScheduleTicks(
        { cron: '0 3 * * *', timezone: 'Mars/Olympus', start: day(1), end: day(2) },
        10,
      ),
    ).toThrow(ScheduleTickError)
  })
})

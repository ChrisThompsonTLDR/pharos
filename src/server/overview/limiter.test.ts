import { describe, expect, it } from 'vitest'
import { ConcurrencyLimiter, overviewConcurrency } from './limiter'

function gate() {
  let open: () => void = () => undefined
  const closed = new Promise<void>((resolve) => {
    open = resolve
  })
  return { closed, open }
}

describe('the overview concurrency limiter', () => {
  it('runs at most the limit at once and starts the rest as slots free up, in order', async () => {
    const limiter = new ConcurrencyLimiter()
    const gates = [gate(), gate(), gate(), gate()]
    const started: number[] = []
    let running = 0
    let peak = 0
    const jobs = gates.map((g, i) =>
      limiter.run('db', 2, async () => {
        started.push(i)
        running += 1
        peak = Math.max(peak, running)
        await g.closed
        running -= 1
      }),
    )
    await Promise.resolve()
    expect(started).toEqual([0, 1])
    gates[0]?.open()
    await jobs[0]
    await Promise.resolve()
    expect(started).toEqual([0, 1, 2])
    gates[1]?.open()
    gates[2]?.open()
    gates[3]?.open()
    await Promise.all(jobs)
    expect(started).toEqual([0, 1, 2, 3])
    expect(peak).toBe(2)
  })

  it('frees the slot when the work fails, and keeps databases apart', async () => {
    const limiter = new ConcurrencyLimiter()
    await expect(
      limiter.run('a', 1, async () => {
        throw new Error('timed out')
      }),
    ).rejects.toThrow('timed out')
    expect(await limiter.run('a', 1, async () => 'next')).toBe('next')
    const blocker = gate()
    const held = limiter.run('a', 1, () => blocker.closed)
    expect(await limiter.run('b', 1, async () => 'other database')).toBe('other database')
    blocker.open()
    await held
  })

  it('leaves the pool one connection for the other screens', () => {
    expect(overviewConcurrency(5)).toBe(4)
    expect(overviewConcurrency(2)).toBe(1)
    expect(overviewConcurrency(1)).toBe(1)
  })

  it('refuses a limit that is not a positive whole number', async () => {
    await expect(new ConcurrencyLimiter().run('a', 0, async () => 1)).rejects.toThrow(RangeError)
  })
})

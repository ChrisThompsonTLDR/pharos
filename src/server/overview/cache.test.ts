import { describe, expect, it } from 'vitest'
import { cacheTtlMs, OverviewCache } from './cache'

function clock(start = 1_000_000) {
  let now = start
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('the overview cache', () => {
  it('keeps a result for 15 seconds, shared by whoever asks, and computes it again after that', async () => {
    const time = clock()
    const cache = new OverviewCache(time.now)
    let computed = 0
    const compute = async () => {
      computed += 1
      return { n: computed }
    }
    expect(cacheTtlMs).toBe(15_000)
    expect(await cache.get('a', compute)).toEqual({ value: { n: 1 }, hit: false })
    time.advance(14_999)
    expect(await cache.get('a', compute)).toEqual({ value: { n: 1 }, hit: true })
    time.advance(1)
    expect(await cache.get('a', compute)).toEqual({ value: { n: 2 }, hit: false })
    expect(computed).toBe(2)
  })

  it('keeps separate results per key', async () => {
    const cache = new OverviewCache(clock().now)
    expect((await cache.get('one', async () => 1)).value).toBe(1)
    expect((await cache.get('two', async () => 2)).value).toBe(2)
    expect((await cache.get('one', async () => 3)).value).toBe(1)
  })

  it('runs one query for requests that arrive while it is running', async () => {
    const cache = new OverviewCache(clock().now)
    let computed = 0
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const compute = async () => {
      computed += 1
      await gate
      return 'done'
    }
    const first = cache.get('k', compute)
    const second = cache.get('k', compute)
    release()
    expect((await first).value).toBe('done')
    expect((await second).value).toBe('done')
    expect(computed).toBe(1)
  })

  it('never keeps a failure: the next request asks the database again', async () => {
    const cache = new OverviewCache(clock().now)
    await expect(
      cache.get('k', async () => {
        throw new Error('timed out')
      }),
    ).rejects.toThrow('timed out')
    expect(await cache.get('k', async () => 'fine')).toEqual({ value: 'fine', hit: false })
  })

  it('stays bounded', async () => {
    const time = clock()
    const cache = new OverviewCache(time.now, 3)
    for (const key of ['a', 'b', 'c', 'd']) {
      await cache.get(key, async () => key)
      time.advance(1)
    }
    expect(cache.size).toBe(3)
    expect((await cache.get('a', async () => 'again')).hit).toBe(false)
  })
})

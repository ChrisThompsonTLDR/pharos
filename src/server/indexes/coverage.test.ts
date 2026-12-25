import { describe, expect, it } from 'vitest'
import {
  type CatalogCoverage,
  type IndexCoverage,
  noIndexCoverage,
  noPrefixCoverage,
} from '../dbos/indexRecipes'
import { IndexCoverageStore } from './coverage'

const settings = { statementTimeoutMs: 1_000, poolSize: 1 }
const indexed: IndexCoverage = { ...noIndexCoverage, name: 'full' }

function catalog(coverage: IndexCoverage): CatalogCoverage {
  return { coverage, prefix: noPrefixCoverage, trigram: false }
}

function store(results: IndexCoverage[], clock: { now: number }) {
  const calls: string[] = []
  const instance = new IndexCoverageStore(
    async (url) => {
      calls.push(url)
      const next = results.shift()
      if (next === undefined) {
        throw new Error('no result left')
      }
      return catalog(next)
    },
    () => clock.now,
  )
  return { instance, calls }
}

describe('the cache of index coverage per connection', () => {
  it('reads once and serves the reading until it is older than the recheck time', async () => {
    const clock = { now: 1_000 }
    const { instance, calls } = store([noIndexCoverage, indexed], clock)
    const first = await instance.get('url-a', settings, 60_000)
    clock.now += 59_999
    const again = await instance.get('url-a', settings, 60_000)
    expect(again).toEqual(first)
    expect(calls).toHaveLength(1)
    clock.now += 2
    const later = await instance.get('url-a', settings, 60_000)
    expect(later.coverage).toEqual(indexed)
    expect(later.checkedAtMs).toBe(clock.now)
    expect(calls).toHaveLength(2)
  })

  it('reads again on demand, whatever the age', async () => {
    const clock = { now: 1_000 }
    const { instance, calls } = store([noIndexCoverage, indexed], clock)
    await instance.get('url-a', settings, 60_000)
    const refreshed = await instance.refresh('url-a', settings)
    expect(refreshed.coverage).toEqual(indexed)
    expect((await instance.get('url-a', settings, 60_000)).coverage).toEqual(indexed)
    expect(calls).toHaveLength(2)
  })

  it('keeps one reading per URL', async () => {
    const clock = { now: 1_000 }
    const { instance, calls } = store([noIndexCoverage, indexed], clock)
    expect((await instance.get('url-a', settings, 60_000)).coverage).toEqual(noIndexCoverage)
    expect((await instance.get('url-b', settings, 60_000)).coverage).toEqual(indexed)
    expect(calls).toEqual(['url-a', 'url-b'])
  })

  it('shares one read between requests that arrive together', async () => {
    const clock = { now: 1_000 }
    const { instance, calls } = store([indexed], clock)
    const [one, two] = await Promise.all([
      instance.get('url-a', settings, 60_000),
      instance.get('url-a', settings, 60_000),
    ])
    expect(one).toEqual(two)
    expect(calls).toHaveLength(1)
  })

  it('answers a refresh that arrives while a read is running with that read, not a second one', async () => {
    let release: (coverage: CatalogCoverage) => void = () => undefined
    let calls = 0
    const instance = new IndexCoverageStore(
      () => {
        calls += 1
        return new Promise<CatalogCoverage>((resolve) => {
          release = resolve
        })
      },
      () => 1_000,
    )
    const first = instance.refresh('url-a', settings)
    const second = instance.refresh('url-a', settings)
    const third = instance.get('url-a', settings, 60_000)
    release(catalog(indexed))
    expect((await Promise.all([first, second, third])).map((r) => r.coverage)).toEqual([
      indexed,
      indexed,
      indexed,
    ])
    expect(calls).toBe(1)
    const fourth = instance.refresh('url-a', settings)
    release(catalog(noIndexCoverage))
    expect((await fourth).coverage).toEqual(noIndexCoverage)
    expect(calls).toBe(2)
  })

  it('reads with a one-shot client when no pool size is given', async () => {
    const seen: unknown[] = []
    const instance = new IndexCoverageStore(
      async (_url, given) => {
        seen.push(given)
        return catalog(indexed)
      },
      () => 1,
    )
    await instance.refresh('url-a', { statementTimeoutMs: 5 })
    expect(seen).toEqual([{ statementTimeoutMs: 5 }])
  })

  it('does not keep a failed read: the failure surfaces and the next request reads again', async () => {
    const clock = { now: 1_000 }
    let calls = 0
    const instance = new IndexCoverageStore(
      async () => {
        calls += 1
        if (calls === 1) {
          throw new Error('the catalog could not be read')
        }
        return catalog(indexed)
      },
      () => clock.now,
    )
    await expect(instance.get('url-a', settings, 60_000)).rejects.toThrow('could not be read')
    expect((await instance.get('url-a', settings, 60_000)).coverage).toEqual(indexed)
  })

  it('rejects a recheck time that is not a positive whole number of milliseconds', async () => {
    const { instance } = store([indexed], { now: 1 })
    await expect(instance.get('url-a', settings, 0)).rejects.toThrow('positive whole number')
  })
})

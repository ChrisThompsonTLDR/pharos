import { createHash } from 'node:crypto'
import type { CatalogCoverage } from '../dbos/indexRecipes'
import { type OneShotReadSettings, readIndexCoverage } from '../dbos/read'

export type CoverageReading = CatalogCoverage & { checkedAtMs: number }

type Entry = { reading: Promise<CoverageReading>; checkedAtMs: number; settled: boolean }

type Reader = (url: string, settings: OneShotReadSettings) => Promise<CatalogCoverage>

const maxEntries = 200

function keyOf(url: string): string {
  return createHash('sha256').update(url).digest('hex')
}

export class IndexCoverageStore {
  readonly #read: Reader
  readonly #now: () => number
  readonly #entries = new Map<string, Entry>()

  constructor(read: Reader = readIndexCoverage, now: () => number = Date.now) {
    this.#read = read
    this.#now = now
  }

  async get(
    url: string,
    settings: OneShotReadSettings,
    recheckMs: number,
  ): Promise<CoverageReading> {
    if (!Number.isInteger(recheckMs) || recheckMs <= 0) {
      throw new RangeError('the recheck time must be a positive whole number of milliseconds')
    }
    const existing = this.#entries.get(keyOf(url))
    if (existing !== undefined && existing.checkedAtMs + recheckMs > this.#now()) {
      return existing.reading
    }
    return this.refresh(url, settings)
  }

  /**
   * Reads the catalog again, whatever the age of the cached reading, unless a read for the same URL is
   * already running: then that read answers, so any number of simultaneous callers cost one read.
   */
  refresh(url: string, settings: OneShotReadSettings): Promise<CoverageReading> {
    const key = keyOf(url)
    const running = this.#entries.get(key)
    if (running !== undefined && !running.settled) {
      return running.reading
    }
    const checkedAtMs = this.#now()
    const reading = this.#read(url, settings).then((catalog) => ({ ...catalog, checkedAtMs }))
    const entry: Entry = { reading, checkedAtMs, settled: false }
    this.#entries.delete(key)
    while (this.#entries.size >= maxEntries) {
      const oldest = this.#entries.keys().next()
      if (oldest.done === true) {
        break
      }
      this.#entries.delete(oldest.value)
    }
    this.#entries.set(key, entry)
    reading.then(
      () => {
        entry.settled = true
      },
      () => {
        entry.settled = true
        if (this.#entries.get(key) === entry) {
          this.#entries.delete(key)
        }
      },
    )
    return reading
  }
}

const sharedKey = Symbol.for('dbos-ui.index-coverage')
const shared = globalThis as typeof globalThis & { [sharedKey]?: IndexCoverageStore }

shared[sharedKey] ??= new IndexCoverageStore()

export const indexCoverage: IndexCoverageStore = shared[sharedKey]

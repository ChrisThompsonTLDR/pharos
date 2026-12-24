export const cacheTtlMs = 15_000
const defaultMaxEntries = 1_000

type Entry = { result: Promise<unknown>; expiresAt: number }

export type Cached<T> = { value: T; hit: boolean }

export class OverviewCache {
  readonly #now: () => number
  readonly #maxEntries: number
  readonly #entries = new Map<string, Entry>()

  constructor(now: () => number = Date.now, maxEntries = defaultMaxEntries) {
    this.#now = now
    this.#maxEntries = maxEntries
  }

  get size(): number {
    return this.#entries.size
  }

  async get<T>(key: string, compute: () => Promise<T>): Promise<Cached<T>> {
    const now = this.#now()
    const existing = this.#entries.get(key)
    if (existing !== undefined && existing.expiresAt > now) {
      return { value: (await existing.result) as T, hit: true }
    }
    this.#makeRoom(now)
    const result = compute()
    const entry: Entry = { result, expiresAt: now + cacheTtlMs }
    this.#entries.set(key, entry)
    try {
      return { value: await result, hit: false }
    } catch (error) {
      if (this.#entries.get(key) === entry) {
        this.#entries.delete(key)
      }
      throw error
    }
  }

  #makeRoom(now: number): void {
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) {
        this.#entries.delete(key)
      }
    }
    while (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next()
      if (oldest.done === true) {
        return
      }
      this.#entries.delete(oldest.value)
    }
  }
}

const sharedKey = Symbol.for('dbos-ui.overview-cache')
const shared = globalThis as typeof globalThis & { [sharedKey]?: OverviewCache }

shared[sharedKey] ??= new OverviewCache()

export const overviewCache: OverviewCache = shared[sharedKey]

type Waiter = () => void

class Slots {
  readonly #limit: number
  #running = 0
  readonly #waiting: Waiter[] = []

  constructor(limit: number) {
    this.#limit = limit
  }

  get idle(): boolean {
    return this.#running === 0 && this.#waiting.length === 0
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#limit) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve))
    } else {
      this.#running += 1
    }
    try {
      return await work()
    } finally {
      const next = this.#waiting.shift()
      if (next === undefined) {
        this.#running -= 1
      } else {
        next()
      }
    }
  }
}

export class ConcurrencyLimiter {
  readonly #slots = new Map<string, Slots>()

  async run<T>(key: string, limit: number, work: () => Promise<T>): Promise<T> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError('the concurrency limit must be a positive whole number')
    }
    let slots = this.#slots.get(key)
    if (slots === undefined) {
      slots = new Slots(limit)
      this.#slots.set(key, slots)
    }
    try {
      return await slots.run(work)
    } finally {
      if (slots.idle && this.#slots.get(key) === slots) {
        this.#slots.delete(key)
      }
    }
  }
}

export function overviewConcurrency(poolSize: number): number {
  return Math.max(1, poolSize - 1)
}

const sharedKey = Symbol.for('dbos-ui.overview-limiter')
const shared = globalThis as typeof globalThis & { [sharedKey]?: ConcurrencyLimiter }

shared[sharedKey] ??= new ConcurrencyLimiter()

export const overviewLimiter: ConcurrencyLimiter = shared[sharedKey]

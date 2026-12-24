import { normalizeUsername } from './users'

export type SignInOutcome =
  | { status: 'checked'; valid: boolean }
  | { status: 'throttled'; retryAfterSeconds: number }
  | { status: 'busy' }

export type SignInGuard = {
  attempt(username: string, check: () => Promise<boolean>): Promise<SignInOutcome>
  tracked(): number
}

type Options = {
  now?: () => number
  log?: (message: string) => void
  maxFailures?: number
  windowMs?: number
  firstWaitMs?: number
  maxWaitMs?: number
  maxConcurrent?: number
  maxTracked?: number
}

type Failures = { failures: number; lastFailureAt: number; blockedUntil: number }

// A per-username throttle and a cap on concurrent password checks, both in memory (one app process). It throttles instead of locking out, so a guesser cannot lock the real user out for good. The cap keeps a flood of sign-ins from filling Node's thread pool, which Argon2id shares with DNS lookups and file reads.
export function createSignInGuard(options: Options = {}): SignInGuard {
  const now = options.now ?? Date.now
  const log = options.log ?? (() => {})
  const maxFailures = options.maxFailures ?? 5
  const windowMs = options.windowMs ?? 15 * 60_000
  const firstWaitMs = options.firstWaitMs ?? 30_000
  const maxWaitMs = options.maxWaitMs ?? 15 * 60_000
  const maxConcurrent = options.maxConcurrent ?? 2
  const maxTracked = options.maxTracked ?? 10_000
  const records = new Map<string, Failures>()
  let inFlight = 0

  function forget(at: number) {
    for (const [name, record] of records) {
      if (record.blockedUntil <= at && at - record.lastFailureAt > windowMs) {
        records.delete(name)
      }
    }
    while (records.size > maxTracked) {
      const oldest = records.keys().next()
      if (oldest.done === true) {
        return
      }
      records.delete(oldest.value)
    }
  }

  function fail(name: string, at: number) {
    const known = records.get(name)
    const stale = known === undefined || at - known.lastFailureAt > windowMs
    const failures = stale ? 1 : known.failures + 1
    const blockedUntil =
      failures < maxFailures
        ? 0
        : at + Math.min(maxWaitMs, firstWaitMs * 2 ** (failures - maxFailures))
    records.delete(name)
    records.set(name, { failures, lastFailureAt: at, blockedUntil })
    if (blockedUntil > 0) {
      log(
        `sign-in throttled for ${JSON.stringify(name.slice(0, 100))} for ${Math.ceil((blockedUntil - at) / 1000)} seconds after ${failures} failed attempts`,
      )
    }
    forget(at)
  }

  return {
    tracked: () => records.size,
    async attempt(username, check) {
      const name = normalizeUsername(username)
      const at = now()
      const blockedUntil = records.get(name)?.blockedUntil ?? 0
      if (blockedUntil > at) {
        return { status: 'throttled', retryAfterSeconds: Math.ceil((blockedUntil - at) / 1000) }
      }
      if (inFlight >= maxConcurrent) {
        return { status: 'busy' }
      }
      inFlight += 1
      try {
        const valid = await check()
        if (valid) {
          records.delete(name)
        } else {
          fail(name, now())
        }
        return { status: 'checked', valid }
      } finally {
        inFlight -= 1
      }
    },
  }
}

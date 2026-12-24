import { describe, expect, it } from 'vitest'
import { createSignInGuard } from './signInGuard'

function setup(options: Parameters<typeof createSignInGuard>[0] = {}) {
  let now = 1_000_000
  const logged: string[] = []
  const guard = createSignInGuard({ now: () => now, log: (m) => logged.push(m), ...options })
  return {
    guard,
    logged,
    advance: (ms: number) => {
      now += ms
    },
  }
}

const wrong = async () => false
const right = async () => true

describe('the sign-in guard', () => {
  it('lets five wrong passwords through to the check and throttles the sixth attempt', async () => {
    const { guard } = setup()
    for (let i = 0; i < 5; i++) {
      expect(await guard.attempt('admin', wrong)).toEqual({ status: 'checked', valid: false })
    }
    expect(await guard.attempt('admin', wrong)).toEqual({
      status: 'throttled',
      retryAfterSeconds: 30,
    })
  })

  it('refuses the right password while throttled, without running the check', async () => {
    const { guard } = setup()
    for (let i = 0; i < 5; i++) await guard.attempt('admin', wrong)
    let ran = false
    const outcome = await guard.attempt('admin', async () => {
      ran = true
      return true
    })
    expect(outcome.status).toBe('throttled')
    expect(ran).toBe(false)
  })

  it('leaves another user unaffected', async () => {
    const { guard } = setup()
    for (let i = 0; i < 5; i++) await guard.attempt('admin', wrong)
    expect(await guard.attempt('viewer', right)).toEqual({ status: 'checked', valid: true })
  })

  it('treats a name case-insensitively and ignores surrounding space', async () => {
    const { guard } = setup()
    for (let i = 0; i < 5; i++) await guard.attempt(i % 2 === 0 ? 'Admin' : ' admin ', wrong)
    expect((await guard.attempt('ADMIN', right)).status).toBe('throttled')
  })

  it('accepts the right password once the wait is over, and resets the count', async () => {
    const { guard, advance } = setup()
    for (let i = 0; i < 5; i++) await guard.attempt('admin', wrong)
    advance(30_000)
    expect(await guard.attempt('admin', right)).toEqual({ status: 'checked', valid: true })
    for (let i = 0; i < 5; i++) {
      expect((await guard.attempt('admin', wrong)).status).toBe('checked')
    }
  })

  it('doubles the wait per further failure: 30, 60, 120 seconds, capped at 900', async () => {
    const { guard, advance } = setup()
    const seen: number[] = []
    for (let i = 0; i < 5; i++) await guard.attempt('admin', wrong)
    for (let i = 0; i < 7; i++) {
      const refused = await guard.attempt('admin', right)
      if (refused.status !== 'throttled') throw new Error('expected a throttle')
      seen.push(refused.retryAfterSeconds)
      advance(refused.retryAfterSeconds * 1000)
      await guard.attempt('admin', wrong)
    }
    expect(seen).toEqual([30, 60, 120, 240, 480, 900, 900])
  })

  it('forgets failures older than 15 minutes', async () => {
    const { guard, advance } = setup()
    for (let i = 0; i < 4; i++) await guard.attempt('admin', wrong)
    advance(15 * 60_000 + 1)
    await guard.attempt('admin', wrong)
    expect((await guard.attempt('admin', wrong)).status).toBe('checked')
  })

  it('does not count a throttled attempt as a further failure', async () => {
    const { guard, advance } = setup()
    for (let i = 0; i < 5; i++) await guard.attempt('admin', wrong)
    for (let i = 0; i < 20; i++) await guard.attempt('admin', wrong)
    advance(30_000)
    expect((await guard.attempt('admin', right)).status).toBe('checked')
  })

  it('logs when a throttle starts, with the name and never a password', async () => {
    const { guard, logged } = setup()
    for (let i = 0; i < 5; i++) await guard.attempt('admin', wrong)
    expect(logged).toEqual(['sign-in throttled for "admin" for 30 seconds after 5 failed attempts'])
  })

  it('caps concurrent checks and answers busy past the cap', async () => {
    const { guard } = setup({ maxConcurrent: 2 })
    const release: Array<() => void> = []
    const slow = () => new Promise<boolean>((resolve) => release.push(() => resolve(false)))
    const first = guard.attempt('a', slow)
    const second = guard.attempt('b', slow)
    expect(await guard.attempt('c', right)).toEqual({ status: 'busy' })
    for (const r of release) r()
    await Promise.all([first, second])
    expect(await guard.attempt('c', right)).toEqual({ status: 'checked', valid: true })
  })

  it('frees its slot when a check throws, and rethrows', async () => {
    const { guard } = setup({ maxConcurrent: 1 })
    await expect(
      guard.attempt('a', async () => {
        throw new Error('database down')
      }),
    ).rejects.toThrow('database down')
    expect((await guard.attempt('a', right)).status).toBe('checked')
  })

  it('bounds the names it remembers', async () => {
    const { guard } = setup({ maxTracked: 3 })
    for (const name of ['a', 'b', 'c', 'd', 'e']) await guard.attempt(name, wrong)
    expect(guard.tracked()).toBeLessThanOrEqual(3)
  })
})

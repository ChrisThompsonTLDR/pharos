import { afterEach, describe, expect, it, vi } from 'vitest'
import { signIn } from './session'

function answer(status: number, body: unknown, headers: Record<string, string> = {}) {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ csrfToken: 'token' }))
      .mockResolvedValueOnce(Response.json(body, { status, headers })),
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('signing in', () => {
  it('shows the server message when sign-ins are throttled', async () => {
    answer(
      429,
      { error: 'too_many_attempts', message: 'Too many failed sign-ins; try again later' },
      { 'retry-after': '30' },
    )
    expect(await signIn('admin', 'x')).toBe('Too many failed sign-ins; try again later (30 s)')
  })

  it('shows the server message when too many sign-ins are running', async () => {
    answer(503, { error: 'busy', message: 'Too many sign-ins at once; try again in a moment' })
    expect(await signIn('admin', 'x')).toBe('Too many sign-ins at once; try again in a moment')
  })
})

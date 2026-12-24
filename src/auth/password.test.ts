import { afterEach, describe, expect, it, vi } from 'vitest'
import { changePassword } from './session'
import { resetPassword } from './users'

function answer(status: number, body: unknown) {
  const fetchMock = vi.fn().mockResolvedValue(Response.json(body, { status }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('changing your own password', () => {
  it('posts both passwords with the forgery token and returns null on success', async () => {
    const fetchMock = answer(200, {})
    expect(await changePassword('csrf', 'old-password-123', 'new-password-456')).toBeNull()
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(path).toBe('/api/auth/password')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('csrf')
    expect(JSON.parse(init.body as string)).toEqual({
      currentPassword: 'old-password-123',
      newPassword: 'new-password-456',
    })
  })

  it('returns the server message when the current password is wrong', async () => {
    answer(403, { error: 'wrong_password', message: 'The current password is wrong' })
    expect(await changePassword('csrf', 'x', 'new-password-456')).toBe(
      'The current password is wrong',
    )
  })

  it('throws on an answer that carries no message', async () => {
    answer(500, null)
    await expect(changePassword('csrf', 'x', 'new-password-456')).rejects.toThrow(/HTTP 500/)
  })
})

describe('an admin resetting a password', () => {
  it('patches the user with the new password', async () => {
    const fetchMock = answer(200, { user: {} })
    await resetPassword('csrf', '7', 'new-password-456')
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(path).toBe('/api/users/7')
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual({ password: 'new-password-456' })
  })
})

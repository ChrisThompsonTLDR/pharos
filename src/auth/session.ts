import { createIsomorphicFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import type { SessionView } from '../server/auth/endpoints'
import { sessionView } from '../server/auth/endpoints'
import { getAuthDeps } from '../server/runtime'

export type { SessionView }

export const loadSession = createIsomorphicFn()
  .server((): Promise<SessionView> => sessionView(getAuthDeps(), getRequest()))
  .client(async (): Promise<SessionView> => {
    const response = await fetch('/api/auth/session', { headers: { accept: 'application/json' } })
    if (!response.ok) {
      throw new Error(`the session could not be read: HTTP ${response.status}`)
    }
    return response.json()
  })

export async function signOut(csrfToken: string): Promise<void> {
  const response = await fetch('/api/auth/logout', {
    method: 'POST',
    headers: { 'x-csrf-token': csrfToken },
  })
  if (!response.ok) {
    throw new Error(`signing out failed: HTTP ${response.status}`)
  }
  window.location.assign('/login')
}

export async function changePassword(
  csrfToken: string,
  currentPassword: string,
  newPassword: string,
): Promise<string | null> {
  const response = await fetch('/api/auth/password', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      accept: 'application/json',
    },
    body: JSON.stringify({ currentPassword, newPassword }),
  })
  if (response.ok) {
    return null
  }
  const refusal = (await response.json().catch(() => null)) as { message?: string } | null
  if (typeof refusal?.message === 'string') {
    return refusal.message
  }
  throw new Error(`Changing the password failed: the server answered HTTP ${response.status}`)
}

export async function signIn(username: string, password: string): Promise<string | null> {
  const csrf = await fetch('/api/auth/csrf')
  if (!csrf.ok) {
    throw new Error(`Sign-in failed: the sign-in token could not be fetched (HTTP ${csrf.status})`)
  }
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const response = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
    body: JSON.stringify({ username, password }),
  })
  if (response.status === 401) {
    return ((await response.json()) as { message: string }).message
  }
  if (response.status === 429 || response.status === 503) {
    const { message } = (await response.json()) as { message: string }
    const wait = response.headers.get('retry-after')
    return response.status === 429 && wait !== null ? `${message} (${wait} s)` : message
  }
  if (response.status === 403) {
    const refusal = (await response
      .clone()
      .json()
      .catch(() => null)) as { error?: string; message?: string } | null
    if (refusal?.error === 'account_disabled' && typeof refusal.message === 'string') {
      return refusal.message
    }
  }
  if (!response.ok) {
    throw new Error(`Sign-in failed: the server answered HTTP ${response.status}`)
  }
  return null
}

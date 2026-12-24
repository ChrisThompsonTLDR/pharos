export type ManagedUser = {
  id: string
  username: string
  role: 'viewer' | 'operator' | 'admin'
  source: 'local' | 'oidc'
  disabled: boolean
  createdAt: string
}

export function deleteWarning(source: ManagedUser['source']): string | null {
  return source === 'oidc'
    ? 'Deleting an OIDC user does not keep them out: their next sign-in at the provider creates a new viewer account (an admin if their subject is listed in PHAROS_OIDC_ADMIN_SUBJECTS). Disable the user instead to remove their access.'
    : null
}

export class UserApiError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UserApiError'
  }
}

async function call(
  csrfToken: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(path, {
    method,
    headers: {
      'x-csrf-token': csrfToken,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const message =
      typeof payload === 'object' && payload !== null && 'message' in payload
        ? String(payload.message)
        : `The server answered HTTP ${response.status}`
    throw new UserApiError(message)
  }
  return payload
}

export async function fetchUsers(csrfToken: string): Promise<ManagedUser[]> {
  const payload = (await call(csrfToken, 'GET', '/api/users')) as { users: ManagedUser[] }
  return payload.users
}

export function createUser(
  csrfToken: string,
  input: { username: string; password: string; role: string },
): Promise<unknown> {
  return call(csrfToken, 'POST', '/api/users', input)
}

export function changeRole(csrfToken: string, id: string, role: string): Promise<unknown> {
  return call(csrfToken, 'PATCH', `/api/users/${id}`, { role })
}

export function setDisabled(csrfToken: string, id: string, disabled: boolean): Promise<unknown> {
  return call(csrfToken, 'PATCH', `/api/users/${id}`, { disabled })
}

export function resetPassword(csrfToken: string, id: string, password: string): Promise<unknown> {
  return call(csrfToken, 'PATCH', `/api/users/${id}`, { password })
}

export function deleteUser(csrfToken: string, id: string): Promise<unknown> {
  return call(csrfToken, 'DELETE', `/api/users/${id}`)
}

import { nullWhenNotJson, readJsonBody } from '../requestBody'
import { readCookie, serializeCookie } from './cookies'
import {
  type AuthDeps,
  csrfHeader,
  loginCsrfCookie,
  principalOf,
  sameSecret,
  sessionCookie,
} from './gate'
import { hashPassword, needsRehash, verifyPassword } from './password'
import { createSession, deleteSession, newToken } from './sessions'
import { parseNewPassword, UserAdminError } from './user-admin'
import { findUser, replacePassword, type UserRow } from './users'

export type SessionView = {
  authMode: AuthDeps['authMode']
  user: { username: string; role: string } | null
  csrfToken: string | null
}

function json(
  status: number,
  body: unknown,
  cookies: string[] = [],
  extra: Record<string, string> = {},
): Response {
  const headers = new Headers({ 'cache-control': 'no-store', ...extra })
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie)
  }
  return Response.json(body, { status, headers })
}

function requireLocal(deps: AuthDeps): Response | null {
  return deps.authMode === 'local'
    ? null
    : json(404, { error: 'not_found', message: 'local sign-in is not enabled' })
}

export async function sessionView(deps: AuthDeps, request: Request): Promise<SessionView> {
  const principal = await principalOf(deps, request)
  return {
    authMode: deps.authMode,
    user: principal === null ? null : { username: principal.username, role: principal.role },
    csrfToken: principal?.csrfToken ?? null,
  }
}

export async function sessionEndpoint(deps: AuthDeps, request: Request): Promise<Response> {
  return json(200, await sessionView(deps, request))
}

export function csrfEndpoint(deps: AuthDeps): Response {
  const refused = requireLocal(deps)
  if (refused !== null) {
    return refused
  }
  const csrfToken = newToken()
  return json(200, { csrfToken }, [serializeCookie(loginCsrfCookie, csrfToken)])
}

export async function loginEndpoint(deps: AuthDeps, request: Request): Promise<Response> {
  const refused = requireLocal(deps)
  if (refused !== null) {
    return refused
  }
  const cookie = readCookie(request.headers.get('cookie'), loginCsrfCookie)
  const presented = request.headers.get(csrfHeader)
  if (
    cookie === undefined ||
    cookie === '' ||
    presented === null ||
    !sameSecret(presented, cookie)
  ) {
    return json(403, { error: 'csrf', message: `${csrfHeader} is missing or wrong` })
  }
  const body: unknown = await readJsonBody(request).catch(nullWhenNotJson)
  if (
    typeof body !== 'object' ||
    body === null ||
    !('username' in body) ||
    !('password' in body) ||
    typeof body.username !== 'string' ||
    typeof body.password !== 'string'
  ) {
    return json(400, { error: 'bad_request', message: 'username and password are required' })
  }
  const { username, password } = body
  const found: { user: UserRow | undefined } = { user: undefined }
  const outcome = await deps.signInGuard.attempt(username, async () => {
    found.user = await findUser(deps.pool, username)
    const passwordHash = found.user?.password_hash ?? null
    const valid = await verifyPassword(passwordHash ?? deps.absentUserHash, password)
    return valid && found.user !== undefined && passwordHash !== null
  })
  if (outcome.status === 'throttled') {
    return json(
      429,
      { error: 'too_many_attempts', message: 'Too many failed sign-ins; try again later' },
      [],
      { 'retry-after': String(outcome.retryAfterSeconds) },
    )
  }
  if (outcome.status === 'busy') {
    return json(
      503,
      { error: 'busy', message: 'Too many sign-ins at once; try again in a moment' },
      [],
      { 'retry-after': '1' },
    )
  }
  const user = found.user
  if (!outcome.valid || user === undefined) {
    return json(401, { error: 'invalid_credentials', message: 'Invalid username or password' })
  }
  if (user.disabled) {
    return json(403, {
      error: 'account_disabled',
      message: 'This account is disabled; ask an admin to enable it',
    })
  }
  if (user.password_hash !== null && needsRehash(user.password_hash)) {
    await deps.pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      user.id,
      await hashPassword(password),
    ])
  }
  const session = await createSession(
    deps.pool,
    user.id,
    deps.sessionIdleTimeoutHours,
    deps.sessionMaxHours,
  )
  return json(200, { username: user.username, role: user.role, csrfToken: session.csrfToken }, [
    serializeCookie(sessionCookie, session.token),
  ])
}

export async function logoutEndpoint(deps: AuthDeps, request: Request): Promise<Response> {
  if (deps.authMode === 'insecure-no-auth') {
    return json(404, { error: 'not_found', message: 'there are no sessions to end' })
  }
  const token = readCookie(request.headers.get('cookie'), sessionCookie)
  if (token !== undefined && token !== '') {
    await deleteSession(deps.pool, token)
  }
  return json(200, {}, [serializeCookie(sessionCookie, '', { expire: true })])
}

export async function changePasswordEndpoint(deps: AuthDeps, request: Request): Promise<Response> {
  const refused = requireLocal(deps)
  if (refused !== null) {
    return refused
  }
  const principal = await principalOf(deps, request)
  if (principal === null || principal.userId === null) {
    return json(401, { error: 'unauthenticated', message: 'Sign in first' })
  }
  const body: unknown = await readJsonBody(request).catch(nullWhenNotJson)
  if (
    typeof body !== 'object' ||
    body === null ||
    !('currentPassword' in body) ||
    !('newPassword' in body) ||
    typeof body.currentPassword !== 'string'
  ) {
    return json(400, {
      error: 'bad_request',
      message: 'currentPassword and newPassword are required',
    })
  }
  let newPassword: string
  try {
    newPassword = parseNewPassword(body.newPassword)
  } catch (error) {
    if (error instanceof UserAdminError) {
      return json(error.status, { error: error.code, message: error.message })
    }
    throw error
  }
  const stored = await deps.pool.query<{ password_hash: string | null }>(
    "SELECT password_hash FROM users WHERE id = $1 AND source = 'local'",
    [principal.userId],
  )
  const currentHash = stored.rows[0]?.password_hash ?? null
  const valid = await verifyPassword(currentHash ?? deps.absentUserHash, body.currentPassword)
  if (currentHash === null || !valid) {
    return json(403, { error: 'wrong_password', message: 'The current password is wrong' })
  }
  const hash = await hashPassword(newPassword)
  await replacePassword(
    deps.pool,
    principal,
    principal.userId,
    hash,
    readCookie(request.headers.get('cookie'), sessionCookie),
  )
  return json(200, {})
}

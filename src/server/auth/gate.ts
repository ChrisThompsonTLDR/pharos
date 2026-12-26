import { timingSafeEqual } from 'node:crypto'
import type pg from 'pg'
import { auditRefusedByRole } from '../actions/refusal'
import type { AuthMode } from '../config'
import {
  BodyTooLargeError,
  bodyTooLargeResponse,
  maxBodyBytes,
  maxPublicBodyBytes,
} from '../requestBody'
import { readCookie } from './cookies'
import { hostAllowed } from './hosts'
import type { OidcClient } from './oidc'
import { classify, hasRole, isPagePath, isSafeMethod, type Role } from './policy'
import { touchSession } from './sessions'
import type { SignInGuard } from './signInGuard'

export const sessionCookie = '__Host-pharos-session'
export const loginCsrfCookie = '__Host-pharos-login-csrf'
export const csrfHeader = 'x-csrf-token'
export const backgroundPollHeader = 'x-background-poll'

export type Principal = {
  userId: string | null
  username: string
  role: Role
  csrfToken: string | null
}

export type AuthDeps = {
  pool: pg.Pool
  authMode: AuthMode
  sessionIdleTimeoutHours: number
  sessionMaxHours: number
  absentUserHash: string
  signInGuard: SignInGuard
  oidc: OidcClient | undefined
  allowedHosts: readonly string[]
}

export const anonymous: Principal = {
  userId: null,
  username: 'anonymous',
  role: 'admin',
  csrfToken: null,
}

export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export async function principalOf(deps: AuthDeps, request: Request): Promise<Principal | null> {
  if (deps.authMode === 'insecure-no-auth') {
    return anonymous
  }
  const token = readCookie(request.headers.get('cookie'), sessionCookie)
  if (token === undefined || token === '') {
    return null
  }
  const background =
    isSafeMethod(request.method) && request.headers.get(backgroundPollHeader) === '1'
  const session = await touchSession(
    deps.pool,
    token,
    deps.sessionIdleTimeoutHours,
    deps.sessionMaxHours,
    !background,
  )
  return session ?? null
}

function json(status: number, body: Record<string, string>): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

export class SessionEndedError extends Error {
  constructor() {
    super('Sign in first')
    this.name = 'SessionEndedError'
  }
}

export function isSessionEnded(error: unknown): error is SessionEndedError {
  return error instanceof Error && error.name === 'SessionEndedError'
}

export function sessionEndedResponse(error: SessionEndedError): Response {
  return json(401, { error: 'unauthenticated', message: error.message })
}

export async function principalFor(deps: AuthDeps, request: Request): Promise<Principal> {
  const principal = await principalOf(deps, request)
  if (principal === null) {
    // The gate saw a live session; another request can end it before this handler reads it again.
    throw new SessionEndedError()
  }
  return principal
}

function wantsPage(request: Request, url: URL): boolean {
  if (request.method !== 'GET') {
    return false
  }
  const accept = request.headers.get('accept') ?? '*/*'
  // Link preview services ask for a page with */*, not text/html.
  return accept.includes('text/html') || (accept.includes('*/*') && isPagePath(url.pathname))
}

function unauthenticated(request: Request, url: URL): Response {
  if (wantsPage(request, url)) {
    const next = encodeURIComponent(`${url.pathname}${url.search}`)
    return new Response(null, { status: 302, headers: { location: `/login?next=${next}` } })
  }
  return json(401, { error: 'unauthenticated' })
}

function declaredSizeRefusal(request: Request, isPublic: boolean): Response | null {
  const length = request.headers.get('content-length')
  if (length === null) {
    return null
  }
  if (!/^[0-9]+$/.test(length)) {
    return json(400, { error: 'bad_request', message: 'Content-Length must be a whole number' })
  }
  const limit = isPublic ? maxPublicBodyBytes : maxBodyBytes
  if (Number(length) > limit) {
    return bodyTooLargeResponse(new BodyTooLargeError(limit))
  }
  return null
}

function sameOriginRefusal(request: Request, url: URL): string | null {
  const site = request.headers.get('sec-fetch-site')
  if (site !== null && site !== 'same-origin') {
    return `this request came from ${site === 'none' ? 'outside a page' : `a ${site} page`}; only pages of this app may change anything`
  }
  const origin = request.headers.get('origin')
  if (origin !== null) {
    let originHost: string
    try {
      originHost = new URL(origin).host
    } catch {
      return 'the Origin header is not a valid origin'
    }
    if (originHost !== (request.headers.get('host') ?? url.host)) {
      return 'the request came from another origin; only pages of this app may change anything'
    }
  }
  const length = request.headers.get('content-length')
  const hasBody =
    (length !== null && length !== '0') || request.headers.get('transfer-encoding') !== null
  if (hasBody && !/^application\/json\s*(;|$)/i.test(request.headers.get('content-type') ?? '')) {
    return 'a request with a body must have content-type application/json'
  }
  return null
}

export async function gate(deps: AuthDeps, request: Request): Promise<Response | null> {
  const url = new URL(request.url)
  const host = request.headers.get('host') ?? url.host
  if (!hostAllowed(host, deps.authMode === 'insecure-no-auth', deps.allowedHosts)) {
    return json(403, {
      error: 'host_not_allowed',
      message:
        'this app does not answer for the host name in this request; open it at localhost or add the name to PHAROS_ALLOWED_HOSTS',
    })
  }
  const requirement = classify(request.method, url.pathname)
  if ('refuse' in requirement) {
    return json(400, { error: requirement.refuse })
  }
  if (!isSafeMethod(request.method)) {
    const refusal = sameOriginRefusal(request, url)
    if (refusal !== null) {
      return json(403, { error: 'cross_site', message: refusal })
    }
    const tooLarge = declaredSizeRefusal(request, 'public' in requirement)
    if (tooLarge !== null) {
      return tooLarge
    }
  }
  if ('public' in requirement) {
    return null
  }
  const principal = await principalOf(deps, request)
  if (principal === null) {
    return unauthenticated(request, url)
  }
  if (!isSafeMethod(request.method) && principal.csrfToken !== null) {
    const presented = request.headers.get(csrfHeader)
    if (presented === null || !sameSecret(presented, principal.csrfToken)) {
      return json(403, { error: 'csrf', message: `${csrfHeader} is missing or wrong` })
    }
  }
  if (!hasRole(principal.role, requirement.role)) {
    await auditRefusedByRole(deps.pool, principal, requirement.role, request)
    return json(403, { error: 'forbidden', required: requirement.role })
  }
  return null
}

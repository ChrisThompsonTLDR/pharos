import { readCookie, safeNext, serializeCookie } from './cookies'
import { type AuthDeps, sessionCookie } from './gate'
import { completeFlow, flowLifetimeSeconds, OidcError, oidcFlowCookie, startFlow } from './oidc'
import { findOrCreateOidcUser } from './oidc-users'
import { createSession } from './sessions'

function redirect(location: string, cookies: string[]): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store' })
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie)
  }
  return new Response(null, { status: 302, headers })
}

function failure(error: OidcError): Response {
  console.error(`oidc sign-in refused: ${error.message}`)
  return redirect(`/login?error=${error.failure}`, [
    serializeCookie(oidcFlowCookie, '', { expire: true }),
  ])
}

function notEnabled(): Response {
  return Response.json(
    { error: 'not_found', message: 'OIDC sign-in is not enabled' },
    { status: 404, headers: { 'cache-control': 'no-store' } },
  )
}

export async function oidcLoginEndpoint(deps: AuthDeps, request: Request): Promise<Response> {
  if (deps.oidc === undefined) {
    return notEnabled()
  }
  const next = safeNext(new URL(request.url).searchParams.get('next'))
  try {
    const started = await startFlow(deps.oidc, next)
    return redirect(started.location, [
      serializeCookie(oidcFlowCookie, started.sealedFlow, { maxAgeSeconds: flowLifetimeSeconds }),
    ])
  } catch (error) {
    if (error instanceof OidcError) {
      return failure(error)
    }
    throw error
  }
}

export async function oidcCallbackEndpoint(deps: AuthDeps, request: Request): Promise<Response> {
  if (deps.oidc === undefined) {
    return notEnabled()
  }
  const sealedFlow = readCookie(request.headers.get('cookie'), oidcFlowCookie)
  try {
    const identity = await completeFlow(deps.oidc, sealedFlow, new URL(request.url).searchParams)
    const user = await findOrCreateOidcUser(deps.pool, identity, deps.oidc.settings.adminSubjects)
    if (user.disabled) {
      throw new OidcError('account_disabled', `user ${user.id} is disabled`)
    }
    const session = await createSession(
      deps.pool,
      user.id,
      deps.sessionIdleTimeoutHours,
      deps.sessionMaxHours,
    )
    return redirect(safeNext(identity.nextPath), [
      serializeCookie(sessionCookie, session.token),
      serializeCookie(oidcFlowCookie, '', { expire: true }),
    ])
  } catch (error) {
    if (error instanceof OidcError) {
      return failure(error)
    }
    throw error
  }
}

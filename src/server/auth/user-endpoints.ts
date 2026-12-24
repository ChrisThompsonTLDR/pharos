import { nullWhenNotJson, readJsonBody } from '../requestBody'
import { type AuthDeps, type Principal, principalOf } from './gate'
import { addUser, listUsers, removeUser, UserAdminError, updateUser } from './user-admin'

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

async function handle(deps: AuthDeps, work: () => Promise<Response>): Promise<Response> {
  if (deps.authMode === 'insecure-no-auth') {
    return json(404, {
      error: 'not_found',
      message: 'user management is not available without authentication',
    })
  }
  try {
    return await work()
  } catch (error) {
    if (error instanceof UserAdminError) {
      return json(error.status, { error: error.code, message: error.message })
    }
    throw error
  }
}

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await readJsonBody(request).catch(nullWhenNotJson)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new UserAdminError(400, 'bad_request', 'A JSON object body is required')
  }
  return body as Record<string, unknown>
}

async function actorOf(deps: AuthDeps, request: Request): Promise<Principal> {
  const principal = await principalOf(deps, request)
  if (principal === null) {
    // The gate saw a live session; another request can end it before this handler reads it again.
    throw new UserAdminError(401, 'unauthenticated', 'Sign in first')
  }
  return principal
}

export function listUsersEndpoint(deps: AuthDeps): Promise<Response> {
  return handle(deps, async () => json(200, { users: await listUsers(deps.pool) }))
}

export function createUserEndpoint(deps: AuthDeps, request: Request): Promise<Response> {
  return handle(deps, async () => {
    const body = await bodyOf(request)
    const user = await addUser(
      deps.pool,
      await actorOf(deps, request),
      body as Parameters<typeof addUser>[2],
    )
    return json(201, { user })
  })
}

export function updateUserEndpoint(deps: AuthDeps, request: Request, id: string) {
  return handle(deps, async () => {
    const user = await updateUser(
      deps.pool,
      await actorOf(deps, request),
      id,
      await bodyOf(request),
    )
    return json(200, { user })
  })
}

export function deleteUserEndpoint(
  deps: AuthDeps,
  request: Request,
  id: string,
): Promise<Response> {
  return handle(deps, async () => {
    await removeUser(deps.pool, await actorOf(deps, request), id)
    return json(200, {})
  })
}

import type { AuthDeps } from '../auth/gate'
import { verifyChain } from './chain'
import { readAuditPage } from './log'
import { AuditQueryError, parseAuditQuery } from './query'

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

export async function auditLogEndpoint(deps: AuthDeps, request: Request): Promise<Response> {
  let query: ReturnType<typeof parseAuditQuery>
  try {
    query = parseAuditQuery(new URL(request.url).searchParams)
  } catch (error) {
    if (error instanceof AuditQueryError) {
      return json(400, { error: 'bad_request', message: error.message })
    }
    throw error
  }
  return json(200, await readAuditPage(deps.pool, query))
}

export async function auditChainEndpoint(deps: AuthDeps): Promise<Response> {
  return json(200, await verifyChain(deps.pool))
}

import { createMiddleware, createStart } from '@tanstack/react-start'
import { gate, isSessionEnded, sessionEndedResponse } from './server/auth/gate'
import { bodyTooLargeResponse, isBodyTooLarge } from './server/requestBody'
import { getAuthDeps } from './server/runtime'
import { withSecurityHeaders } from './server/securityHeaders'

const authGate = createMiddleware().server(async ({ request, next }) => {
  const refusal = await gate(getAuthDeps(), request)
  if (refusal !== null) {
    return withSecurityHeaders(refusal)
  }
  try {
    const result = await next()
    withSecurityHeaders(result.response)
    return result
  } catch (error) {
    if (isBodyTooLarge(error)) {
      return withSecurityHeaders(bodyTooLargeResponse(error))
    }
    if (isSessionEnded(error)) {
      return withSecurityHeaders(sessionEndedResponse(error))
    }
    throw error
  }
})

export const startInstance = createStart(() => ({ requestMiddleware: [authGate] }))

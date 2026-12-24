import { createRouter } from '@tanstack/react-router'
import { createIsomorphicFn } from '@tanstack/react-start'
import { routeTree } from './routeTree.gen'
import { newNonce } from './server/securityHeaders'

const ssrOptions = createIsomorphicFn().server(() => ({ nonce: newNonce() }))

export function getRouter() {
  return createRouter({
    routeTree,
    scrollRestoration: true,
    caseSensitive: true,
    ssr: ssrOptions(),
  })
}

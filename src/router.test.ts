import { describe, expect, it } from 'vitest'
import { getRouter } from './router'

function matched(path: string): string[] {
  return getRouter()
    .matchRoutes(path, {})
    .map((match) => match.routeId)
}

describe('router paths', () => {
  it('matches the exact case of a route', () => {
    expect(matched('/connections')).toContain('/connections')
    expect(matched('/api/connections/7')).toContain('/api/connections/$id')
  })

  it.each(['/Connections', '/API/connections', '/Api/Connections/7', '/Audit-Log', '/USERS'])(
    'does not match the case variant %s, so the router and the access policy agree',
    (path) => {
      const routes = matched(path)
      expect(routes).not.toContain('/connections')
      expect(routes).not.toContain('/api/connections/')
      expect(routes).not.toContain('/api/connections/$id')
      expect(routes).not.toContain('/audit-log')
    },
  )
})

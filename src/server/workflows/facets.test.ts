import { describe, expect, it } from 'vitest'
import { facetFailureStatus } from './facets'

describe('the HTTP status of a failed facets request', () => {
  it('answers a timeout with 504 and a busy pool with 503, like the list', () => {
    expect(facetFailureStatus({ error: 'query_timeout', message: 'm' })).toBe(504)
    expect(facetFailureStatus({ error: 'pool_busy', message: 'm' })).toBe(503)
    expect(facetFailureStatus({ error: 'unsupported_schema_version', message: 'm' })).toBe(409)
    expect(facetFailureStatus({ error: 'permission_denied', message: 'm' })).toBe(502)
    expect(facetFailureStatus({ error: 'database_unreachable', message: 'm' })).toBe(502)
  })
})

import { describe, expect, it } from 'vitest'
import { deleteWarning } from './users'

describe('the warning before deleting a user', () => {
  it('tells an admin that deleting an OIDC user does not keep them out, and to disable instead', () => {
    const warning = deleteWarning('oidc')
    expect(warning).toContain('does not keep them out')
    expect(warning).toContain('new viewer account')
    expect(warning).toContain('Disable')
  })

  it('has no warning for a local user', () => {
    expect(deleteWarning('local')).toBeNull()
  })
})

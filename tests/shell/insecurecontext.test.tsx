import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  InsecureContextNotice,
  insecureContextMessage,
  isInsecureContext,
} from '../../src/components/shell/InsecureContextNotice'

describe('the sign-in notice about secure cookies', () => {
  it('says what the cookie needs', () => {
    expect(insecureContextMessage).toBe(
      'Sign-in cookies are Secure and need HTTPS, or http://localhost.',
    )
  })

  it('shows only when the page is not a secure context', () => {
    expect(isInsecureContext({ isSecureContext: false })).toBe(true)
    expect(isInsecureContext({ isSecureContext: true })).toBe(false)
  })

  it('renders nothing on the server, so the first client render matches it on https', () => {
    expect(renderToStaticMarkup(<InsecureContextNotice />)).toBe('')
  })
})

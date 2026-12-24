import { useEffect, useState } from 'react'

export const insecureContextMessage =
  'Sign-in cookies are Secure and need HTTPS, or http://localhost.'

/** True when the browser says the page is not a secure context, so the Secure sign-in cookie would be dropped. */
export function isInsecureContext(scope: { isSecureContext: boolean }): boolean {
  return !scope.isSecureContext
}

/**
 * Renders nothing on the server and on the first client render, so hydration matches; the effect
 * then shows the notice only when the page is not a secure context (plain HTTP on a non-localhost address).
 */
export function InsecureContextNotice() {
  const [insecure, setInsecure] = useState(false)
  useEffect(() => setInsecure(isInsecureContext(window)), [])
  if (!insecure) return null
  return <p className="text-muted">{insecureContextMessage}</p>
}

export const oidcFailures = {
  state: 'The sign-in request did not match this browser, or it expired. Start again.',
  provider_unreachable: 'The identity provider could not be reached. Try again later.',
  account_disabled: 'This account is disabled. Ask an admin.',
  provider_denied: 'The identity provider did not let you sign in.',
  provider_rejected: 'The identity provider refused the sign-in request.',
  nonce: 'The identity provider answered a different sign-in request. Start again.',
  token_expired: 'The identity provider returned an expired sign-in token.',
  token_signature: 'The identity provider returned a token that is not signed by its keys.',
  token_invalid: 'The identity provider returned a sign-in token that could not be validated.',
} as const

export type OidcFailure = keyof typeof oidcFailures

export function isOidcFailure(value: string | null): value is OidcFailure {
  return value !== null && Object.hasOwn(oidcFailures, value)
}

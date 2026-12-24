import { hkdfSync } from 'node:crypto'
import { createRemoteJWKSet, errors, type JWTVerifyGetKey, jwtVerify } from 'jose'
import * as client from 'openid-client'
import type { OidcSettings } from '../config'
import { DecryptionError, decryptSecret, encryptSecret } from '../connections/secrets'
import { sameSecret } from './gate'
import type { OidcFailure } from './oidc-failures'

export const oidcFlowCookie = '__Host-dbos-ui-oidc-flow'
export const flowLifetimeSeconds = 600
export const clockToleranceSeconds = 5
const maxNextPathLength = 1_024
const flowContext = 'oidc-flow:v1'

export class OidcError extends Error {
  constructor(
    readonly failure: OidcFailure,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`${failure}: ${detail}`, options)
    this.name = 'OidcError'
  }
}

export type OidcClient = {
  settings: OidcSettings
  flowKey: Buffer
  configuration(): Promise<client.Configuration>
}

export function flowKeyFrom(encryptionKey: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', encryptionKey, Buffer.alloc(0), 'dbos-ui oidc flow v1', 32))
}

export type FlowState = {
  state: string
  nonce: string
  codeVerifier: string
  nextPath: string
  issuedAtMs: number
}

export function sealFlow(flowKey: Buffer, flow: FlowState): string {
  return encryptSecret(flowKey, flowContext, JSON.stringify(flow))
}

function isFlowState(value: unknown): value is FlowState {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const flow = value as Record<string, unknown>
  return (
    typeof flow.state === 'string' &&
    typeof flow.nonce === 'string' &&
    typeof flow.codeVerifier === 'string' &&
    typeof flow.nextPath === 'string' &&
    typeof flow.issuedAtMs === 'number'
  )
}

export function openFlow(flowKey: Buffer, sealed: string | undefined, nowMs: number): FlowState {
  if (sealed === undefined || sealed === '') {
    throw new OidcError('state', 'the request carries no sign-in cookie')
  }
  let flow: unknown
  try {
    flow = JSON.parse(decryptSecret(flowKey, flowContext, sealed))
  } catch (error) {
    if (error instanceof DecryptionError || error instanceof SyntaxError) {
      throw new OidcError('state', 'the sign-in cookie was not sealed by this server')
    }
    throw error
  }
  if (!isFlowState(flow)) {
    throw new OidcError('state', 'the sign-in cookie does not hold a sign-in request')
  }
  const ageMs = nowMs - flow.issuedAtMs
  if (ageMs > flowLifetimeSeconds * 1000 || ageMs < -clockToleranceSeconds * 1000) {
    throw new OidcError('state', 'the sign-in request expired')
  }
  return flow
}

function explain(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : ''
    return `${error.message}${cause}`
  }
  return String(error)
}

export function createOidcClient(settings: OidcSettings, encryptionKey: Buffer): OidcClient {
  let discovered: Promise<client.Configuration> | undefined
  return {
    settings,
    flowKey: flowKeyFrom(encryptionKey),
    configuration() {
      discovered ??= client
        .discovery(
          new URL(settings.issuer),
          settings.clientId,
          { client_secret: settings.clientSecret, [client.clockTolerance]: clockToleranceSeconds },
          undefined,
          settings.allowInsecureHttp ? { execute: [client.allowInsecureRequests] } : undefined,
        )
        .catch((error: unknown) => {
          discovered = undefined
          throw error
        })
      return discovered
    },
  }
}

async function discover(oidc: OidcClient): Promise<client.Configuration> {
  try {
    return await oidc.configuration()
  } catch (error) {
    throw new OidcError(
      'provider_unreachable',
      `discovery at ${oidc.settings.issuer} failed: ${explain(error)}`,
      { cause: error },
    )
  }
}

const keySets = new WeakMap<client.Configuration, JWTVerifyGetKey>()

function keysOf(configuration: client.Configuration): JWTVerifyGetKey {
  let keys = keySets.get(configuration)
  if (keys === undefined) {
    const uri = configuration.serverMetadata().jwks_uri
    if (uri === undefined) {
      throw new OidcError('token_invalid', 'the provider publishes no jwks_uri')
    }
    keys = createRemoteJWKSet(new URL(uri))
    keySets.set(configuration, keys)
  }
  return keys
}

export type StartedFlow = { location: string; sealedFlow: string }

export async function startFlow(
  oidc: OidcClient,
  nextPath: string,
  nowMs: number = Date.now(),
): Promise<StartedFlow> {
  const configuration = await discover(oidc)
  const codeVerifier = client.randomPKCECodeVerifier()
  const state = client.randomState()
  const nonce = client.randomNonce()
  const sealedFlow = sealFlow(oidc.flowKey, {
    state,
    nonce,
    codeVerifier,
    nextPath: nextPath.length > maxNextPathLength ? '/' : nextPath,
    issuedAtMs: nowMs,
  })
  const location = client.buildAuthorizationUrl(configuration, {
    redirect_uri: oidc.settings.redirectUrl,
    scope: 'openid email profile',
    code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: 'S256',
    state,
    nonce,
  })
  return { location: location.href, sealedFlow }
}

export type OidcIdentity = {
  issuer: string
  subject: string
  email: string | undefined
  emailVerified: boolean
  preferredUsername: string | undefined
  nextPath: string
}

function failedClaim(error: client.ClientError): unknown {
  const processing = error.cause
  const detail = processing instanceof Error ? processing.cause : undefined
  return typeof detail === 'object' && detail !== null && 'claim' in detail
    ? detail.claim
    : undefined
}

function classify(error: unknown): OidcError {
  if (error instanceof OidcError) {
    return error
  }
  if (error instanceof client.AuthorizationResponseError) {
    return new OidcError('provider_denied', explain(error), { cause: error })
  }
  if (error instanceof client.ResponseBodyError) {
    return new OidcError('provider_rejected', explain(error), { cause: error })
  }
  if (error instanceof errors.JWKSTimeout) {
    return new OidcError('provider_unreachable', explain(error), { cause: error })
  }
  if (
    error instanceof errors.JWSSignatureVerificationFailed ||
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JWKSMultipleMatchingKeys
  ) {
    return new OidcError('token_signature', explain(error), { cause: error })
  }
  if (error instanceof errors.JOSEError) {
    return new OidcError('token_invalid', explain(error), { cause: error })
  }
  if (error instanceof TypeError && error.message === 'fetch failed') {
    return new OidcError('provider_unreachable', explain(error), { cause: error })
  }
  if (error instanceof client.ClientError) {
    const claim = failedClaim(error)
    if (error.code === 'OAUTH_JWT_CLAIM_COMPARISON_FAILED' && claim === 'nonce') {
      return new OidcError('nonce', explain(error), { cause: error })
    }
    if (error.code === 'OAUTH_JWT_TIMESTAMP_CHECK_FAILED' && claim === 'exp') {
      return new OidcError('token_expired', explain(error), { cause: error })
    }
    const inner = error.cause
    if (inner instanceof Error && /signature verification failed/.test(inner.message)) {
      return new OidcError('token_signature', explain(error), { cause: error })
    }
    return new OidcError('token_invalid', explain(error), { cause: error })
  }
  throw error
}

export async function completeFlow(
  oidc: OidcClient,
  sealedFlow: string | undefined,
  params: URLSearchParams,
  nowMs: number = Date.now(),
): Promise<OidcIdentity> {
  const flow = openFlow(oidc.flowKey, sealedFlow, nowMs)
  const state = params.get('state')
  if (state === null || !sameSecret(state, flow.state)) {
    throw new OidcError('state', 'the state parameter is missing or does not match')
  }
  const denied = params.get('error')
  if (denied !== null) {
    throw new OidcError('provider_denied', `the provider answered error=${denied}`)
  }
  try {
    const configuration = await discover(oidc)
    const callback = new URL(oidc.settings.redirectUrl)
    callback.search = params.toString()
    const tokens = await client.authorizationCodeGrant(configuration, callback, {
      pkceCodeVerifier: flow.codeVerifier,
      expectedState: flow.state,
      expectedNonce: flow.nonce,
      idTokenExpected: true,
    })
    const claims = tokens.claims()
    if (tokens.id_token !== undefined) {
      await jwtVerify(tokens.id_token, keysOf(configuration), {
        issuer: configuration.serverMetadata().issuer,
        audience: oidc.settings.clientId,
        algorithms: ['RS256'],
        clockTolerance: clockToleranceSeconds,
      })
    }
    if (claims === undefined || typeof claims.sub !== 'string' || claims.sub === '') {
      throw new OidcError('token_invalid', 'the ID token has no subject')
    }
    return {
      issuer: oidc.settings.issuer,
      subject: claims.sub,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      emailVerified: claims.email_verified === true || claims.email_verified === 'true',
      preferredUsername:
        typeof claims.preferred_username === 'string' ? claims.preferred_username : undefined,
      nextPath: flow.nextPath,
    }
  } catch (error) {
    throw classify(error)
  }
}

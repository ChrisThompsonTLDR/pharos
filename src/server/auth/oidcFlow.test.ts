import * as client from 'openid-client'
import { describe, expect, it } from 'vitest'
import { decryptSecret, encryptSecret } from '../connections/secrets'
import {
  createOidcClient,
  flowKeyFrom,
  flowLifetimeSeconds,
  type OidcClient,
  OidcError,
  openFlow,
  sealFlow,
  startFlow,
} from './oidc'

const encryptionKey = Buffer.alloc(32, 9)
const flowKey = flowKeyFrom(encryptionKey)
const now = 1_800_000_000_000
const flow = {
  state: 'state-value',
  nonce: 'nonce-value',
  codeVerifier: 'verifier-value',
  nextPath: '/queues',
  issuedAtMs: now,
}

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof OidcError) {
      return error.failure
    }
    throw error
  }
  throw new Error('the flow was accepted')
}

const offlineConfiguration = new client.Configuration(
  { issuer: 'https://idp.example', authorization_endpoint: 'https://idp.example/auth' },
  'dbos-ui',
  'client-secret',
)

const offlineClient: OidcClient = {
  settings: {
    issuer: 'https://idp.example',
    clientId: 'dbos-ui',
    clientSecret: 'client-secret',
    redirectUrl: 'https://ui.example/api/auth/oidc/callback',
    allowInsecureHttp: false,
    adminSubjects: [],
  },
  flowKey,
  configuration: async () => offlineConfiguration,
}

describe('a sign-in in progress, sealed in its cookie', () => {
  it('opens to what was sealed', () => {
    expect(openFlow(flowKey, sealFlow(flowKey, flow), now + 1000)).toEqual(flow)
  })

  it('is refused as a state failure when absent, altered, sealed under another key or not a flow', () => {
    const sealed = sealFlow(flowKey, flow)
    const altered = `${sealed.slice(0, -2)}${sealed.endsWith('AA') ? 'AB' : 'AA'}`
    expect(refusal(() => openFlow(flowKey, undefined, now))).toBe('state')
    expect(refusal(() => openFlow(flowKey, '', now))).toBe('state')
    expect(refusal(() => openFlow(flowKey, altered, now))).toBe('state')
    expect(refusal(() => openFlow(flowKeyFrom(Buffer.alloc(32, 8)), sealed, now))).toBe('state')
    expect(
      refusal(() => openFlow(flowKey, encryptSecret(flowKey, 'oidc-flow:v1', '{}'), now)),
    ).toBe('state')
  })

  it('expires after ten minutes, and is refused when issued in the future', () => {
    const sealed = sealFlow(flowKey, flow)
    expect(openFlow(flowKey, sealed, now + flowLifetimeSeconds * 1000).state).toBe('state-value')
    expect(refusal(() => openFlow(flowKey, sealed, now + flowLifetimeSeconds * 1000 + 1))).toBe(
      'state',
    )
    expect(refusal(() => openFlow(flowKey, sealed, now - 60_000))).toBe('state')
  })

  it('is sealed under a key derived from, and never equal to, the connection-string key', () => {
    expect(flowKey.equals(encryptionKey)).toBe(false)
    const sealed = sealFlow(flowKey, flow)
    expect(() => decryptSecret(encryptionKey, 'oidc-flow:v1', sealed)).toThrow()
  })
})

describe('starting sign-ins', () => {
  it('keeps nothing on the server, so a flood of starts cannot crowd out a real one', async () => {
    const first = await startFlow(offlineClient, '/workflows', now)
    const states = new Set<string>()
    for (let i = 0; i < 200; i += 1) {
      const started = await startFlow(offlineClient, '/', now)
      states.add(new URL(started.location).searchParams.get('state') ?? '')
      expect(openFlow(flowKey, started.sealedFlow, now).state).toBe(
        new URL(started.location).searchParams.get('state'),
      )
    }
    expect(states.size).toBe(200)
    const opened = openFlow(flowKey, first.sealedFlow, now + 1000)
    expect(opened.nextPath).toBe('/workflows')
    expect(new URL(first.location).searchParams.get('state')).toBe(opened.state)
  })

  it('derives the flow key from the encryption key when the client is made', () => {
    const made = createOidcClient(offlineClient.settings, encryptionKey)
    expect(made.flowKey.equals(flowKey)).toBe(true)
  })

  it('sends PKCE S256, the state and the nonce sealed in the cookie', async () => {
    const started = await startFlow(offlineClient, '/', now)
    const url = new URL(started.location)
    const opened = openFlow(flowKey, started.sealedFlow, now)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('code_challenge')).toBe(
      await client.calculatePKCECodeChallenge(opened.codeVerifier),
    )
    expect(url.searchParams.get('nonce')).toBe(opened.nonce)
  })

  it('falls back to the home page for a next address too long for a cookie', async () => {
    const started = await startFlow(offlineClient, `/workflows?q=${'x'.repeat(2000)}`, now)
    expect(openFlow(flowKey, started.sealedFlow, now).nextPath).toBe('/')
  })
})

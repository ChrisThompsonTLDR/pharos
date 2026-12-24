import { createServer, request, type Server } from 'node:http'

export const providerPort = 5557
export const issuer = `http://127.0.0.1:${providerPort}/dex`
export const clientId = 'dbos-ui-test'
export const clientSecret = 'dex-test-client-secret'
export const redirectUrl = 'http://dbos-ui.test/api/auth/oidc/callback'
export const userPassword = 'dex-test-password-1'
export const idTokenLifetimeSeconds = 2
export const clockToleranceSeconds = 5

export type ProxyMode = 'pass' | 'corrupt-signature' | 'delay-token' | 'down'

export type ProviderProxy = {
  setMode(mode: ProxyMode): void
  stop(): Promise<void>
}

function upstreamUrl(): URL {
  const value = process.env.PHAROS_TEST_OIDC_UPSTREAM
  if (value === undefined || value === '') {
    throw new Error(
      'PHAROS_TEST_OIDC_UPSTREAM must point at the Dex container (see scripts/run-store-tests.sh)',
    )
  }
  return new URL(value)
}

function corruptSignature(body: Buffer): Buffer {
  const parsed = JSON.parse(body.toString('utf8')) as { id_token: string }
  const [header, payload, signature] = parsed.id_token.split('.')
  if (header === undefined || payload === undefined || signature === undefined) {
    throw new Error('the provider did not return a signed ID token')
  }
  const flipped = signature[10] === 'A' ? 'B' : 'A'
  parsed.id_token = [
    header,
    payload,
    `${signature.slice(0, 10)}${flipped}${signature.slice(11)}`,
  ].join('.')
  return Buffer.from(JSON.stringify(parsed))
}

export async function startProviderProxy(): Promise<ProviderProxy> {
  const upstream = upstreamUrl()
  let mode: ProxyMode = 'pass'
  const server: Server = createServer((incoming, outgoing) => {
    if (mode === 'down') {
      incoming.socket.destroy()
      return
    }
    const isToken = incoming.url?.startsWith('/dex/token') === true
    const forwarded = request(
      {
        host: upstream.hostname,
        port: upstream.port,
        path: incoming.url,
        method: incoming.method,
        headers: { ...incoming.headers, host: upstream.host },
      },
      (answer) => {
        if (!isToken || mode === 'pass') {
          outgoing.writeHead(answer.statusCode ?? 502, answer.headers)
          answer.pipe(outgoing)
          return
        }
        const chunks: Buffer[] = []
        answer.on('data', (chunk: Buffer) => chunks.push(chunk))
        answer.on('end', () => {
          const original = Buffer.concat(chunks)
          const body = mode === 'corrupt-signature' ? corruptSignature(original) : original
          const delay =
            mode === 'delay-token' ? (idTokenLifetimeSeconds + clockToleranceSeconds + 1) * 1000 : 0
          setTimeout(() => {
            const headers = { ...answer.headers, 'content-length': String(body.length) }
            delete headers['transfer-encoding']
            outgoing.writeHead(answer.statusCode ?? 502, headers)
            outgoing.end(body)
          }, delay)
        })
      },
    )
    forwarded.on('error', () => incoming.socket.destroy())
    incoming.pipe(forwarded)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(providerPort, '127.0.0.1', resolve)
  })
  return {
    setMode(next) {
      mode = next
    },
    stop() {
      return new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
    },
  }
}

export type BrowserStart = { authorizeUrl: string; flowCookie: string }

export async function beginSignIn(baseUrl: string, next?: string): Promise<BrowserStart> {
  const query = next === undefined ? '' : `?next=${encodeURIComponent(next)}`
  const response = await fetch(`${baseUrl}/api/auth/oidc/login${query}`, { redirect: 'manual' })
  if (response.status !== 302) {
    throw new Error(`starting OIDC sign-in answered HTTP ${response.status}`)
  }
  const location = response.headers.get('location')
  const cookie = response.headers.getSetCookie()[0]?.split(';')[0]
  if (location === null || cookie === undefined) {
    throw new Error('starting OIDC sign-in returned no redirect or no flow cookie')
  }
  return { authorizeUrl: location, flowCookie: cookie }
}

function formAction(html: string, base: URL): URL {
  const match = /<form[^>]*action="([^"]*)"/.exec(html)
  if (match?.[1] === undefined) {
    throw new Error(`the provider login page has no form:\n${html.slice(0, 500)}`)
  }
  return new URL(match[1].replaceAll('&amp;', '&'), base)
}

export async function signInAtProvider(
  authorizeUrl: string,
  email: string,
  password = userPassword,
): Promise<URL> {
  let current = new URL(authorizeUrl)
  let next: { method: 'GET' } | { method: 'POST'; body: string } = { method: 'GET' }
  for (let hop = 0; hop < 12; hop += 1) {
    const response = await fetch(
      current,
      next.method === 'GET'
        ? { redirect: 'manual' }
        : {
            method: 'POST',
            redirect: 'manual',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: next.body,
          },
    )
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location !== null) {
      const target = new URL(location, current)
      if (`${target.origin}${target.pathname}` === redirectUrl) {
        return target
      }
      current = target
      next = { method: 'GET' }
      continue
    }
    if (response.status === 200) {
      const html = await response.text()
      current = formAction(html, current)
      next = { method: 'POST', body: new URLSearchParams({ login: email, password }).toString() }
      continue
    }
    throw new Error(`the provider answered HTTP ${response.status} at ${current.pathname}`)
  }
  throw new Error('the provider did not redirect back to the app')
}

export function callback(baseUrl: string, authorized: URL, flowCookie: string | undefined) {
  return fetch(`${baseUrl}/api/auth/oidc/callback${authorized.search}`, {
    redirect: 'manual',
    headers: flowCookie === undefined ? {} : { cookie: flowCookie },
  })
}

export async function subjectOf(email: string): Promise<string> {
  const authorize = new URL(`${issuer}/auth`)
  authorize.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUrl,
    scope: 'openid email',
    state: 'subject-lookup',
    nonce: 'subject-lookup',
  }).toString()
  const authorized = await signInAtProvider(authorize.toString(), email)
  const code = authorized.searchParams.get('code')
  if (code === null) {
    throw new Error('the provider returned no authorization code')
  }
  const response = await fetch(`${issuer}/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUrl,
    }).toString(),
  })
  const body = (await response.json()) as { id_token?: string }
  const payload = body.id_token?.split('.')[1]
  if (payload === undefined) {
    throw new Error(`the provider returned no ID token: HTTP ${response.status}`)
  }
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub: string }
  return claims.sub
}

import { readFileSync } from 'node:fs'
import http from 'node:http'

function required(name) {
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} is required`)
  }
  return value
}

const base = new URL(required('PROBE_BASE'))
const username = required('PROBE_USERNAME')
const password = readFileSync(required('PROBE_PASSWORD_FILE'), 'utf8').trim()
const origin = process.env.PROBE_ORIGIN

function request(method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: base.hostname, port: base.port === '' ? 80 : base.port, method, path, headers },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            cookies: res.headers['set-cookie'] ?? [],
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

function expect(label, condition, detail) {
  if (!condition) {
    process.stderr.write(`FAIL ${label}: ${detail}\n`)
    process.exit(1)
  }
  process.stdout.write(`ok ${label}\n`)
}

const host = { host: base.host }

const health = await request('GET', '/health', host)
expect(
  `health through ${base.host}`,
  health.status === 200 && /^\{"status":"ok","version":"\d+\.\d+\.\d+"\}$/.test(health.text),
  `${health.status} ${health.text}`,
)

const csrf = await request('GET', '/api/auth/csrf', host)
expect('csrf token issued', csrf.status === 200 && csrf.cookies.length === 1, `${csrf.status}`)
const csrfToken = JSON.parse(csrf.text).csrfToken
const loginCookie = csrf.cookies[0].split(';')[0]

const payload = JSON.stringify({ username, password })
const login = await request(
  'POST',
  '/api/auth/login',
  {
    ...host,
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    'x-csrf-token': csrfToken,
    cookie: loginCookie,
    ...(origin === undefined ? {} : { origin }),
  },
  payload,
)
expect('admin sign-in answered 200', login.status === 200, `${login.status} ${login.text}`)
const sessionCookie = login.cookies
  .map((cookie) => cookie.split(';')[0])
  .find((cookie) => cookie.startsWith('__Host-dbos-ui-session='))
expect('session cookie issued', sessionCookie !== undefined, 'no session cookie')

const session = await request('GET', '/api/auth/session', { ...host, cookie: sessionCookie })
const view = JSON.parse(session.text)
expect(
  'session is the admin',
  session.status === 200 && view.user?.username === username && view.user?.role === 'admin',
  session.text,
)

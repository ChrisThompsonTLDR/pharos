import { existsSync, rmSync } from 'node:fs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDbosDatabase, type DbosDatabase } from './dbos'
import { markerPath, markerPickle } from './pickle-marker/marker'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const inlineLimit = 262_144
const loadLimit = 16_777_216
const created = Date.now() - 600_000

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }
type Part = Record<string, unknown>

let store: TestDatabase
let server: Server
let data: DbosDatabase
let admin: Signed
let viewer: Signed
const secrets: string[] = []

async function signIn(username: string, password: string): Promise<Signed> {
  const csrf = await fetch(`${server.baseUrl}/api/auth/csrf`)
  const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const response = await fetch(`${server.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, cookie: loginCookie },
    body: JSON.stringify({ username, password }),
  })
  expect(response.status).toBe(200)
  const cookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const body = (await response.json()) as { csrfToken: string }
  return { cookie, csrfToken: body.csrfToken }
}

async function call(
  who: Signed | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Reply> {
  const response = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(who === null ? {} : { cookie: who.cookie, 'x-csrf-token': who.csrfToken }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text)
  } catch {
    json = {}
  }
  return { status: response.status, text, json }
}

const query = (id: string) => new URLSearchParams({ id }).toString()

async function payloads(id: string, who: Signed = admin) {
  const reply = await call(who, 'GET', `/api/workflow-payloads?${query(id)}`)
  expect(reply.status, reply.text.slice(0, 200)).toBe(200)
  const body = reply.json.payloads as { status: string; input: Part; output: Part }
  return { reply, ...body }
}

async function loaded(id: string, part: string, who: Signed = admin) {
  const reply = await call(
    who,
    'GET',
    `/api/workflow-payload-load?${query(id)}&${new URLSearchParams({ part })}`,
  )
  expect(reply.status, reply.text.slice(0, 200)).toBe(200)
  const body = reply.json.body as { status: string; serialization: string | null; part: Part }
  return { reply, ...body }
}

type Seed = {
  id: string
  status?: string
  serialization: string | null
  split?: { input?: string | null; output?: string | null }
  inline?: { input?: string | null; output?: string | null }
}

async function seed(rows: readonly Seed[]) {
  await data.admin(async (c) => {
    for (const row of rows) {
      await c.query(
        `INSERT INTO dbos.workflow_status
           (workflow_uuid, status, name, application_name, created_at, updated_at,
            serialization, inputs, output)
         VALUES ($1, $2, 'checkout', 'shop', $3, $3, $4, $5, $6)`,
        [
          row.id,
          row.status ?? 'SUCCESS',
          created,
          row.serialization,
          row.inline?.input ?? null,
          row.inline?.output ?? null,
        ],
      )
      if (row.split?.input !== undefined) {
        await c.query('INSERT INTO dbos.workflow_input (workflow_uuid, inputs) VALUES ($1, $2)', [
          row.id,
          row.split.input,
        ])
      }
      if (row.split?.output !== undefined) {
        await c.query('INSERT INTO dbos.workflow_output (workflow_uuid, output) VALUES ($1, $2)', [
          row.id,
          row.split.output,
        ])
      }
    }
  })
}

const superjson = (value: unknown) =>
  JSON.stringify({ json: value, __dbos_serializer: 'superjson' })

const tsInput = superjson([{ order: 7 }])
const tsOutput = superjson({ shipped: true })
const portableInput = JSON.stringify({ positionalArgs: [{ order: 8 }], namedArgs: {} })
const markup = '<img src=x onerror=alert(1)><script>alert(2)</script>'

describe.each([125, 132])('at DBOS schema version %i', (version) => {
  beforeAll(async () => {
    rmSync(markerPath, { force: true })
    store = await createDatabase()
    data = await createDbosDatabase(version, { workflowTables: true })
    server = await startServer({
      PHAROS_STORE_URL: store.url,
      PHAROS_AUTH_MODE: 'local',
      PHAROS_ADMIN_USERNAME: 'admin',
      PHAROS_ADMIN_PASSWORD: adminPassword,
    })
    const client = new pg.Client({ connectionString: store.url })
    await client.connect()
    try {
      await client.query('INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)', [
        'vera',
        await hashPassword(viewerPassword),
        'viewer',
      ])
    } finally {
      await client.end()
    }
    admin = await signIn('admin', adminPassword)
    viewer = await signIn('vera', viewerPassword)
    await seed([
      {
        id: 'wf-split',
        serialization: 'js_superjson',
        split: { input: tsInput, output: tsOutput },
      },
      {
        id: 'wf-inline',
        serialization: 'js_superjson',
        inline: { input: superjson(['legacy']), output: superjson('legacy result') },
      },
      {
        id: 'wf-both',
        serialization: 'js_superjson',
        inline: { input: superjson(['stale']), output: superjson('stale result') },
        split: { input: tsInput, output: tsOutput },
      },
      { id: 'wf-portable', serialization: 'portable_json', split: { input: portableInput } },
      {
        id: 'wf-running',
        status: 'PENDING',
        serialization: 'js_superjson',
        split: { input: tsInput },
      },
      {
        id: 'wf-edge',
        serialization: 'portable_json',
        split: {
          input: `"${'x'.repeat(inlineLimit - 2)}"`,
          output: `"${'x'.repeat(inlineLimit - 1)}"`,
        },
      },
      {
        id: 'wf-wide',
        serialization: 'portable_json',
        split: { input: `"${'€'.repeat(100_000)}"` },
      },
      {
        id: 'wf-huge',
        serialization: 'portable_json',
        split: { input: `"${'x'.repeat(300_000)}"`, output: `"${'y'.repeat(300_000)}"` },
      },
      {
        id: 'wf-py',
        serialization: 'py_pickle',
        split: { input: 'gASVBQAAAAAAAACMAXiULg==', output: 'gASVBQAAAAAAAACMAXiULg==' },
      },
      {
        id: 'wf-marker',
        serialization: 'py_pickle',
        split: { input: markerPickle, output: markerPickle },
        inline: { input: markerPickle },
      },
      {
        id: 'wf-yaml',
        serialization: 'yaml_v2',
        split: { input: 'secret-looking: value', output: 'other-looking: value' },
      },
      { id: 'wf-untagged', serialization: null, split: { input: '[1,2]', output: '3' } },
      {
        id: 'wf-markup',
        serialization: 'portable_json',
        split: { input: JSON.stringify({ m: markup }) },
      },
      { id: 'wf-ceiling', serialization: 'portable_json' },
    ])
    await data.admin((c) =>
      c.query(
        `INSERT INTO dbos.workflow_input (workflow_uuid, inputs)
       VALUES ('wf-ceiling', '"' || repeat('z', ${loadLimit}) || '"')`,
      ),
    )
    const read = await data.makeRole('read')
    const write = await data.makeRole('write')
    secrets.push(read.password, write.password)
    const saved = await call(admin, 'POST', '/api/connections', {
      name: 'payloads',
      readUrl: read.url,
      writeUrl: write.url,
    })
    expect(saved.status).toBe(201)
    for (const who of [admin, viewer]) {
      const active = await call(who, 'PUT', '/api/active-connection', { id: String(saved.json.id) })
      expect(active.status).toBe(200)
    }
  }, 120_000)

  afterAll(async () => {
    rmSync(markerPath, { force: true })
    await server?.stop()
    await store?.drop()
    await data?.drop()
  })

  describe('the payloads endpoint', () => {
    it('is refused without a session and open to a viewer, who gets no secret', async () => {
      expect((await call(null, 'GET', `/api/workflow-payloads?${query('wf-split')}`)).status).toBe(
        401,
      )
      expect(
        (await call(null, 'GET', `/api/workflow-payload-load?${query('wf-split')}&part=input`))
          .status,
      ).toBe(401)
      const { reply, input } = await payloads('wf-split', viewer)
      expect(input.kind).toBe('json')
      for (const secret of secrets) {
        expect(reply.text).not.toContain(secret)
      }
      expect(reply.text).not.toContain('postgres://')
    })

    it('returns a TypeScript default payload as stored, with its size and the limits', async () => {
      const { reply, status, input, output } = await payloads('wf-split')
      expect(status).toBe('SUCCESS')
      expect(input).toEqual({
        kind: 'json',
        serialization: 'js_superjson',
        bytes: Buffer.byteLength(tsInput),
        text: tsInput,
      })
      expect(output).toEqual({
        kind: 'json',
        serialization: 'js_superjson',
        bytes: Buffer.byteLength(tsOutput),
        text: tsOutput,
      })
      expect(reply.json.inlineLimitBytes).toBe(inlineLimit)
      expect(reply.json.loadLimitBytes).toBe(loadLimit)
    })

    it('returns a portable JSON payload', async () => {
      const { input, output } = await payloads('wf-portable')
      expect(input).toEqual({
        kind: 'json',
        serialization: 'portable_json',
        bytes: Buffer.byteLength(portableInput),
        text: portableInput,
      })
      expect(output).toEqual({ kind: 'absent' })
    })

    it('reads the inline status columns of an older row', async () => {
      const { input, output } = await payloads('wf-inline')
      expect(input.text).toBe(superjson(['legacy']))
      expect(output.text).toBe(superjson('legacy result'))
    })

    it('prefers the split tables when both hold a payload, as the SDK does', async () => {
      const { input, output } = await payloads('wf-both')
      expect(input.text).toBe(tsInput)
      expect(output.text).toBe(tsOutput)
    })

    it('says nothing is stored for an output that does not exist yet, and reports the status', async () => {
      const { status, input, output } = await payloads('wf-running')
      expect(status).toBe('PENDING')
      expect(input.kind).toBe('json')
      expect(output).toEqual({ kind: 'absent' })
    })

    it('does not load a payload over 256 KiB, counts the size in bytes, and keeps the reply small', async () => {
      const { reply, input, output } = await payloads('wf-huge')
      expect(input).toEqual({ kind: 'large', serialization: 'portable_json', bytes: 300_002 })
      expect(output).toEqual({ kind: 'large', serialization: 'portable_json', bytes: 300_002 })
      expect(reply.text.length).toBeLessThan(2_000)
      const wide = await payloads('wf-wide')
      expect(wide.input).toEqual({
        kind: 'large',
        serialization: 'portable_json',
        bytes: 300_002,
      })
    })

    it('loads a payload of exactly 256 KiB inline and withholds one byte more', async () => {
      const { input, output } = await payloads('wf-edge')
      expect(input.kind).toBe('json')
      expect(input.bytes).toBe(inlineLimit)
      expect(output).toEqual({
        kind: 'large',
        serialization: 'portable_json',
        bytes: inlineLimit + 1,
      })
    })

    it('shows a pickle by its size only and sends none of its text', async () => {
      const { reply, input, output } = await payloads('wf-py')
      expect(input).toEqual({ kind: 'pickled', bytes: 24 })
      expect(output).toEqual({ kind: 'pickled', bytes: 24 })
      expect(reply.text).not.toContain('gASV')
    })

    it('names an unknown format and its size and sends no content', async () => {
      const yaml = await payloads('wf-yaml')
      expect(yaml.input).toEqual({ kind: 'unknown', format: 'yaml_v2', bytes: 21 })
      expect(yaml.output).toEqual({ kind: 'unknown', format: 'yaml_v2', bytes: 20 })
      expect(yaml.reply.text).not.toContain('secret-looking')
      const untagged = await payloads('wf-untagged')
      expect(untagged.input).toEqual({ kind: 'unknown', format: null, bytes: 5 })
      expect(untagged.output).toEqual({ kind: 'unknown', format: null, bytes: 1 })
      expect(untagged.reply.text).not.toContain('[1,2]')
    })

    it('returns markup in a payload as data, unchanged', async () => {
      const { input } = await payloads('wf-markup')
      expect(JSON.parse(String(input.text))).toEqual({ m: markup })
    })

    it.each([
      ['no id', ''],
      ['an empty id', '?id='],
      ['a control character', `?id=${encodeURIComponent('a\u0001b')}`],
      ['an id over 1,024 characters', `?id=${'x'.repeat(1_025)}`],
    ])('refuses %s', async (_label, search) => {
      const reply = await call(admin, 'GET', `/api/workflow-payloads${search}`)
      expect(reply.status).toBe(400)
      expect(reply.json.error).toBe('bad_request')
    })

    it('answers 404 for a workflow that does not exist', async () => {
      const reply = await call(admin, 'GET', `/api/workflow-payloads?${query('nope')}`)
      expect(reply.status).toBe(404)
      expect(reply.json.error).toBe('not_found')
    })
  })

  describe('the payload load endpoint', () => {
    it('returns the whole text of a payload the list withheld', async () => {
      const { part, status, serialization } = await loaded('wf-huge', 'input')
      expect(status).toBe('SUCCESS')
      expect(serialization).toBe('portable_json')
      expect(part.kind).toBe('json')
      expect(part.bytes).toBe(300_002)
      expect(String(part.text)).toBe(`"${'x'.repeat(300_000)}"`)
      const output = await loaded('wf-huge', 'output')
      expect(String(output.part.text)).toBe(`"${'y'.repeat(300_000)}"`)
    })

    it('refuses to send a payload over 16 MiB, and says how big it is', async () => {
      const { reply, part } = await loaded('wf-ceiling', 'input')
      expect(part).toEqual({ kind: 'large', serialization: 'portable_json', bytes: loadLimit + 2 })
      expect(reply.text.length).toBeLessThan(2_000)
    })

    it('still never sends a pickle or an unknown format', async () => {
      const pickled = await loaded('wf-py', 'input')
      expect(pickled.part).toEqual({ kind: 'pickled', bytes: 24 })
      expect(pickled.reply.text).not.toContain('gASV')
      const yaml = await loaded('wf-yaml', 'output')
      expect(yaml.part).toEqual({ kind: 'unknown', format: 'yaml_v2', bytes: 20 })
      expect(yaml.reply.text).not.toContain('other-looking')
    })

    it('reports an absent output', async () => {
      expect((await loaded('wf-running', 'output')).part).toEqual({ kind: 'absent' })
    })

    it.each([
      ['no part', ''],
      ['an unknown part', '&part=error'],
      ['a part that is a column name', '&part=workflow_status'],
    ])('refuses %s', async (_label, extra) => {
      const reply = await call(
        admin,
        'GET',
        `/api/workflow-payload-load?${query('wf-huge')}${extra}`,
      )
      expect(reply.status).toBe(400)
      expect(reply.json.error).toBe('bad_request')
    })

    it('answers 404 for a workflow that does not exist, and 400 for a bad id', async () => {
      expect(
        (await call(admin, 'GET', `/api/workflow-payload-load?${query('nope')}&part=input`)).status,
      ).toBe(404)
      expect((await call(admin, 'GET', '/api/workflow-payload-load?part=input')).status).toBe(400)
    })
  })

  describe('a pickle that would write a file if it were evaluated', () => {
    it('is a real Python pickle that calls os.system on a path under /tmp', () => {
      const bytes = Buffer.from(markerPickle, 'base64')
      const text = bytes.toString('latin1')
      expect(bytes[0]).toBe(0x80)
      expect(text).toContain('posix')
      expect(text).toContain('system')
      expect(text).toContain(`touch ${markerPath}`)
      expect(bytes.includes(0x93)).toBe(true)
      expect(bytes.includes(0x52)).toBe(true)
      expect(bytes.at(-1)).toBe(0x2e)
    })

    it('is stored as a Python workflow input and output, and shown by size only', async () => {
      expect(existsSync(markerPath)).toBe(false)
      const { reply, input, output } = await payloads('wf-marker')
      expect(input).toEqual({ kind: 'pickled', bytes: markerPickle.length })
      expect(output).toEqual({ kind: 'pickled', bytes: markerPickle.length })
      expect(reply.text).not.toContain(markerPickle)
      for (const side of ['input', 'output']) {
        const body = await loaded('wf-marker', side)
        expect(body.part).toEqual({ kind: 'pickled', bytes: markerPickle.length })
        expect(body.reply.text).not.toContain(markerPickle)
      }
      const detail = await call(admin, 'GET', `/api/workflow-detail?${query('wf-marker')}`)
      expect(detail.status).toBe(200)
      expect(existsSync(markerPath)).toBe(false)
    })
  })
})

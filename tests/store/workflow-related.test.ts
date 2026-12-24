import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashPassword } from '../../src/server/auth/password'
import { createDbosDatabase, type DbosDatabase, insertWorkflows, type NewWorkflow } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const viewerPassword = 'viewer-password-123'
const created = Date.now() - 600_000
const fanOut = 300
const deepChain = 55

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; text: string; json: Record<string, unknown> }
type Found = { id: string; found: true; name: string; status: string; createdAt: number }
type Entry = Found | { id: string; found: false }
type Lineage = {
  parents: Entry[]
  parentsTruncated: boolean
  forkSources: Entry[]
  forkSourcesTruncated: boolean
  pollSeconds: number
}
type Page = {
  workflows: Found[]
  next: { createdAt: number; workflowId: string } | null
  total: number | null
}

let store: TestDatabase
let server: Server
let admin: Signed
let viewer: Signed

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

async function call(who: Signed | null, method: string, path: string, body?: unknown) {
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
  return { status: response.status, text, json } satisfies Reply
}

function address(id: string, section: string, after?: string, total = false): string {
  const params = new URLSearchParams({ id, section })
  if (after !== undefined) {
    params.set('after', after)
  }
  if (total) {
    params.set('total', '1')
  }
  return `/api/workflow-related?${params}`
}

function cursorOf(next: NonNullable<Page['next']>): string {
  return `${next.createdAt}:${next.workflowId}`
}

async function connect(who: Signed, name: string, db: DbosDatabase): Promise<string> {
  const read = await db.makeRole('read')
  const write = await db.makeRole('write')
  const saved = await call(who, 'POST', '/api/connections', {
    name,
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(saved.status).toBe(201)
  return String(saved.json.id)
}

async function activate(who: Signed, id: string) {
  expect((await call(who, 'PUT', '/api/active-connection', { id })).status).toBe(200)
}

function seed(): NewWorkflow[] {
  const at = (offset: number) => created + offset
  const rows: NewWorkflow[] = [
    { id: 'rel-root', createdAt: at(0), name: 'root_flow' },
    { id: 'rel-mid', createdAt: at(10), name: 'mid_flow', parentId: 'rel-root', status: 'ERROR' },
    { id: 'rel-leaf', createdAt: at(20), name: 'leaf_flow', parentId: 'rel-mid' },
    {
      id: 'rel-orphan',
      createdAt: at(30),
      parentId: 'rel-gone-parent',
      forkedFrom: 'rel-gone-source',
    },
    { id: 'rel-alone', createdAt: at(40) },
    { id: 'rel-fan', createdAt: at(50), name: 'fan_out' },
    { id: 'rel-src', createdAt: at(60), name: 'source_flow' },
    { id: 'rel-fork-a', createdAt: at(70), name: 'forked_a', forkedFrom: 'rel-src' },
    { id: 'rel-fork-b', createdAt: at(80), name: 'forked_b', forkedFrom: 'rel-src' },
    { id: 'rel-fork-c', createdAt: at(90), name: 'forked_c', forkedFrom: 'rel-fork-a' },
    { id: 'rel-cycle-a', createdAt: at(100), parentId: 'rel-cycle-b' },
    { id: 'rel-cycle-b', createdAt: at(110), parentId: 'rel-cycle-a' },
    { id: 'rel-self', createdAt: at(120), parentId: 'rel-self', forkedFrom: 'rel-self' },
  ]
  for (let i = 0; i < fanOut; i++) {
    rows.push({
      id: `rel-child-${String(i).padStart(3, '0')}`,
      createdAt: at(1_000 + Math.floor(i / 3)),
      name: 'child_task',
      parentId: 'rel-fan',
    })
  }
  for (let i = 0; i < deepChain; i++) {
    rows.push({
      id: `rel-deep-${String(i).padStart(2, '0')}`,
      createdAt: at(10_000 + i),
      parentId: i === 0 ? null : `rel-deep-${String(i - 1).padStart(2, '0')}`,
    })
  }
  return rows
}

beforeAll(async () => {
  store = await createDatabase()
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
    PHAROS_POLL_DETAIL_SECONDS: '3',
  })
  const storeClient = new pg.Client({ connectionString: store.url })
  await storeClient.connect()
  try {
    await storeClient.query(
      'INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)',
      ['vera', await hashPassword(viewerPassword), 'viewer'],
    )
  } finally {
    await storeClient.end()
  }
  admin = await signIn('admin', adminPassword)
  viewer = await signIn('vera', viewerPassword)
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await store?.drop()
})

describe.each([125, 132])('the related workflows endpoint on schema version %i', (version) => {
  let db: DbosDatabase

  beforeAll(async () => {
    db = await createDbosDatabase(version, { workflowTables: true })
    await db.admin((client) => insertWorkflows(client, seed()))
    const id = await connect(admin, `related-${version}`, db)
    await activate(admin, id)
    await activate(viewer, id)
  }, 120_000)

  afterAll(async () => {
    await db?.drop()
  })

  async function lineageOf(id: string): Promise<Lineage> {
    const reply = await call(admin, 'GET', address(id, 'lineage'))
    expect(reply.status).toBe(200)
    return reply.json as unknown as Lineage
  }

  async function pageOf(
    id: string,
    section: 'children' | 'forks',
    after?: string,
    total = false,
  ): Promise<Page> {
    const reply = await call(admin, 'GET', address(id, section, after, total))
    expect(reply.status).toBe(200)
    return reply.json as unknown as Page
  }

  it('is refused without a session and open to a viewer', async () => {
    expect((await call(null, 'GET', address('rel-root', 'lineage'))).status).toBe(401)
    expect((await call(viewer, 'GET', address('rel-root', 'lineage'))).status).toBe(200)
  })

  it('returns the whole chain of parents nearest first, each with its name and status', async () => {
    const lineage = await lineageOf('rel-leaf')
    expect(lineage.pollSeconds).toBe(3)
    expect(lineage.parents).toEqual([
      {
        id: 'rel-mid',
        found: true,
        name: 'mid_flow',
        status: 'ERROR',
        createdAt: created + 10,
      },
      { id: 'rel-root', found: true, name: 'root_flow', status: 'SUCCESS', createdAt: created },
    ])
    expect(lineage.parentsTruncated).toBe(false)
    expect(lineage.forkSources).toEqual([])
    expect(lineage.forkSourcesTruncated).toBe(false)
  })

  it('returns the whole chain of fork sources, so a fork of a fork lists both', async () => {
    const lineage = await lineageOf('rel-fork-c')
    expect(lineage.forkSources.map((entry) => entry.id)).toEqual(['rel-fork-a', 'rel-src'])
    expect(lineage.parents).toEqual([])
  })

  it('names a parent and a fork source that no longer exist by id, not as an error', async () => {
    const lineage = await lineageOf('rel-orphan')
    expect(lineage.parents).toEqual([{ id: 'rel-gone-parent', found: false }])
    expect(lineage.forkSources).toEqual([{ id: 'rel-gone-source', found: false }])
  })

  it('stops a chain at a deleted ancestor and still lists the ones below it', async () => {
    const client = new pg.Client({ connectionString: db.adminDatabaseUrl })
    await client.connect()
    try {
      await insertWorkflows(client, [
        { id: 'rel-over-gap', createdAt: created + 200, parentId: 'rel-gap-1' },
        { id: 'rel-gap-1', createdAt: created + 190, parentId: 'rel-gap-2' },
      ])
    } finally {
      await client.end()
    }
    const lineage = await lineageOf('rel-over-gap')
    expect(lineage.parents).toEqual([
      expect.objectContaining({ id: 'rel-gap-1', found: true }),
      { id: 'rel-gap-2', found: false },
    ])
  })

  it('answers empty lists for a workflow without relatives', async () => {
    const lineage = await lineageOf('rel-alone')
    expect(lineage).toMatchObject({
      parents: [],
      parentsTruncated: false,
      forkSources: [],
      forkSourcesTruncated: false,
    })
    const children = await pageOf('rel-alone', 'children')
    expect(children.workflows).toEqual([])
    expect(children.next).toBeNull()
    expect(children.total).toBe(0)
    const forks = await pageOf('rel-alone', 'forks')
    expect(forks.workflows).toEqual([])
    expect(forks.next).toBeNull()
    expect(forks.total).toBe(0)
  })

  it('cuts a chain deeper than the cap and says so', async () => {
    const lineage = await lineageOf(`rel-deep-${deepChain - 1}`)
    expect(lineage.parents).toHaveLength(50)
    expect(lineage.parentsTruncated).toBe(true)
    expect(lineage.parents[0]?.id).toBe(`rel-deep-${deepChain - 2}`)
  })

  it.each([
    ['a chain that loops back on itself', 'rel-cycle-a', 'rel-cycle-'],
    ['a workflow that is its own parent and fork source', 'rel-self', 'rel-self'],
  ])(
    'fails loudly on %s, naming the id that repeats, and never lists a workflow twice',
    async (_label, id, named) => {
      const reply = await call(admin, 'GET', address(id, 'lineage'))
      expect(reply.status).toBe(502)
      expect(reply.json.error).toBe('invalid_stored_data')
      expect(String(reply.json.message)).toContain(named)
      expect(reply.json.parents).toBeUndefined()
    },
  )

  it('pages a tie on the created time across the page edge by workflow id', async () => {
    const first = await pageOf('rel-fan', 'children')
    const edge = first.workflows.slice(-2).map((child) => child.createdAt)
    const second = await pageOf(
      'rel-fan',
      'children',
      cursorOf(first.next as NonNullable<Page['next']>),
    )
    expect(new Set([...edge, second.workflows[0]?.createdAt]).size).toBe(1)
  })

  it('pages 200 children at a time, oldest first, with the exact total on the first page', async () => {
    const first = await pageOf('rel-fan', 'children')
    expect(first.workflows).toHaveLength(200)
    expect(first.workflows[0]?.id).toBe('rel-child-000')
    expect(first.workflows.at(-1)?.id).toBe('rel-child-199')
    expect(first.total).toBe(fanOut)
    expect(first.next).not.toBeNull()

    const second = await pageOf(
      'rel-fan',
      'children',
      cursorOf(first.next as NonNullable<Page['next']>),
    )
    expect(second.workflows).toHaveLength(100)
    expect(second.workflows[0]?.id).toBe('rel-child-200')
    expect(second.workflows.at(-1)?.id).toBe('rel-child-299')
    expect(second.total).toBeNull()
    expect(second.next).toBeNull()
  })

  it('keeps children created in the same millisecond in order and loses none across the page edge', async () => {
    const first = await pageOf('rel-fan', 'children')
    const second = await pageOf(
      'rel-fan',
      'children',
      cursorOf(first.next as NonNullable<Page['next']>),
    )
    const ids = [...first.workflows, ...second.workflows].map((child) => child.id)
    expect(ids).toEqual(
      Array.from({ length: fanOut }, (_, i) => `rel-child-${String(i).padStart(3, '0')}`),
    )
  })

  it('counts again on a later page only when asked', async () => {
    const page = await pageOf('rel-fan', 'children', `${created + 1_066}:rel-child-199`, true)
    expect(page.total).toBe(fanOut)
  })

  it('lists the forks made from a workflow, with their names and statuses', async () => {
    const page = await pageOf('rel-src', 'forks')
    expect(page.total).toBe(2)
    expect(page.workflows.map((fork) => [fork.id, fork.name, fork.status])).toEqual([
      ['rel-fork-a', 'forked_a', 'SUCCESS'],
      ['rel-fork-b', 'forked_b', 'SUCCESS'],
    ])
    expect((await pageOf('rel-fork-a', 'forks')).workflows.map((fork) => fork.id)).toEqual([
      'rel-fork-c',
    ])
  })

  it('keeps children and forks apart', async () => {
    expect((await pageOf('rel-src', 'children')).workflows).toEqual([])
    expect((await pageOf('rel-fan', 'forks')).workflows).toEqual([])
  })

  it('answers empty lists for an id that does not exist', async () => {
    expect(await lineageOf('no-such-workflow')).toMatchObject({ parents: [], forkSources: [] })
    expect(await pageOf('no-such-workflow', 'children')).toMatchObject({ workflows: [], total: 0 })
  })

  it('finds the relatives of an id that a path segment could not carry', async () => {
    const client = new pg.Client({ connectionString: db.adminDatabaseUrl })
    await client.connect()
    try {
      await insertWorkflows(client, [
        { id: 'rel/odd id', createdAt: created + 300 },
        { id: 'rel-odd-child', createdAt: created + 310, parentId: 'rel/odd id' },
      ])
    } finally {
      await client.end()
    }
    expect((await pageOf('rel/odd id', 'children')).workflows.map((c) => c.id)).toEqual([
      'rel-odd-child',
    ])
  })

  it.each([
    ['no id', '?section=lineage'],
    ['an empty id', '?id=&section=lineage'],
    ['a control character', `?id=${encodeURIComponent('a\u0001b')}&section=lineage`],
    ['an id over 1,024 characters', `?id=${'x'.repeat(1_025)}&section=lineage`],
  ])('refuses %s with a message', async (_label, query) => {
    const reply = await call(admin, 'GET', `/api/workflow-related${query}`)
    expect(reply.status).toBe(400)
    expect(reply.json.error).toBe('bad_request')
    expect(String(reply.json.message)).toMatch(/^id must/)
  })

  it.each(['', 'steps', 'Children'])('refuses the section %j', async (section) => {
    const reply = await call(admin, 'GET', address('rel-root', section))
    expect(reply.status).toBe(400)
    expect(String(reply.json.message)).toMatch(/^section must be one of/)
  })

  it.each(['abc', '12', '-1:x', '1.5:x', '01:x'])('refuses the cursor %j', async (after) => {
    const reply = await call(admin, 'GET', address('rel-fan', 'children', after))
    expect(reply.status).toBe(400)
    expect(reply.json.error).toBe('bad_request')
    expect(String(reply.json.message)).toMatch(/^after must/)
  })

  it('refuses a cursor on the lineage, which has no pages', async () => {
    const reply = await call(admin, 'GET', address('rel-root', 'lineage', `${created}:rel-root`))
    expect(reply.status).toBe(400)
  })
})

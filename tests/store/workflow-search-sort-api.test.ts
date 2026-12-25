import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDbosDatabase, type DbosDatabase, insertWorkflows } from './dbos'
import { createDatabase, type TestDatabase } from './postgres'
import { startServer } from './server'

const adminPassword = 'first-admin-password-1'
const hour = 3_600_000
const day = 24 * hour
const sortCap = 60

type Signed = { cookie: string; csrfToken: string }
type Server = Awaited<ReturnType<typeof startServer>>
type Reply = { status: number; json: Record<string, unknown> }
type Listed = { id: string; name: string }
type Applied = {
  sort: { field: string; direction: string; cap: number } | null
  search: { text: string; mode: string } | null
  searchBounded: boolean
  trigramIndex: boolean
  bounded: boolean
}

let store: TestDatabase
let server: Server
let data: DbosDatabase
let admin: Signed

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

async function call(method: string, path: string, body?: unknown): Promise<Reply> {
  const response = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      cookie: admin.cookie,
      'x-csrf-token': admin.csrfToken,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
  const text = await response.text()
  return { status: response.status, json: text === '' ? {} : JSON.parse(text) }
}

function ids(reply: Reply): string[] {
  return (reply.json.workflows as Listed[]).map((workflow) => workflow.id)
}

function applied(reply: Reply): Applied {
  return reply.json.applied as Applied
}

async function everyPage(path: string): Promise<{ ids: string[]; pages: number }> {
  const all: string[] = []
  let after: string | null = null
  for (let pages = 1; pages <= 10; pages += 1) {
    const reply: Reply = await call('GET', `${path}${after === null ? '' : `&after=${after}`}`)
    expect(reply.status).toBe(200)
    all.push(...ids(reply))
    if (reply.json.nextOffset === null) {
      return { ids: all, pages }
    }
    after = String(reply.json.nextOffset)
  }
  throw new Error('the sorted list did not end')
}

const prefixIndexes = [
  'CREATE INDEX idx_prefix_name ON dbos.workflow_status (name text_pattern_ops, created_at)',
  'CREATE INDEX idx_prefix_id ON dbos.workflow_status (workflow_uuid text_pattern_ops)',
]

async function setPrefixIndexes(present: boolean): Promise<void> {
  await data.admin(async (client) => {
    if (present) {
      for (const statement of prefixIndexes) {
        await client.query(statement)
      }
    } else {
      await client.query('DROP INDEX IF EXISTS dbos.idx_prefix_name, dbos.idx_prefix_id')
    }
  })
  expect((await call('POST', '/api/index-coverage/recheck')).status).toBe(200)
}

beforeAll(async () => {
  store = await createDatabase()
  data = await createDbosDatabase(132, { workflowTables: true })
  server = await startServer({
    PHAROS_STORE_URL: store.url,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: 'admin',
    PHAROS_ADMIN_PASSWORD: adminPassword,
    PHAROS_STATEMENT_TIMEOUT_SECONDS: '5',
    PHAROS_POOL_SIZE: '2',
    PHAROS_SORT_CAP: String(sortCap),
  })
  admin = await signIn('admin', adminPassword)
  const now = Date.now()
  await data.admin(async (client) => {
    await insertWorkflows(
      client,
      Array.from({ length: 70 }, (_, i) => ({
        id: `cap-${String(i).padStart(3, '0')}`,
        createdAt: now - 50 * 60_000 + i * 1_000,
        name: i < 40 ? `aaa-old-${i}` : `zzz-new-${String(i).padStart(2, '0')}`,
      })),
    )
    await insertWorkflows(client, [
      { id: 'week-pay-1', createdAt: now - 5 * day, name: 'pay-weekly' },
      { id: 'week-pay-2', createdAt: now - 3 * day, name: 'pay-monthly' },
      { id: 'week-repay', createdAt: now - 2 * day, name: 'repay-weekly' },
      { id: 'week-other', createdAt: now - 4 * day, name: 'checkout' },
      { id: 'hour-repay', createdAt: now - 20 * 60_000, name: 'repay-card' },
      { id: 'hour-contains-old', createdAt: now - 3 * hour, name: 'repay-old' },
      { id: 'dir\\one', createdAt: now - 10 * 60_000, name: 'dir\\sub' },
      { id: 'dir-two', createdAt: now - 11 * 60_000, name: 'dirxsub' },
    ])
  })
  const read = await data.makeRole('read')
  const write = await data.makeRole('write')
  const created = await call('POST', '/api/connections', {
    name: 'data',
    readUrl: read.url,
    writeUrl: write.url,
  })
  expect(created.status).toBe(201)
  expect((await call('PUT', '/api/active-connection', { id: created.json.id })).status).toBe(200)
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await store?.drop()
  await data?.drop()
})

describe('sorting through the list endpoint', () => {
  const newest = [
    'hour-repay',
    'dir\\one',
    'dir-two',
    ...Array.from({ length: sortCap - 3 }, (_, i) => `cap-${String(69 - i).padStart(3, '0')}`),
  ]

  it('sorts the newest rows of the configured cap and says so in what it applied', async () => {
    const first = await call('GET', '/api/workflows?range=24h&sort=name')
    expect(first.status).toBe(200)
    expect(applied(first).sort).toEqual({ field: 'name', direction: 'asc', cap: sortCap })
    const every = await everyPage('/api/workflows?range=24h&sort=name')
    expect([...every.ids].sort()).toEqual([...newest].sort())
  })

  it('applies the lower of the configured cap and the step count cap to a step count sort', async () => {
    const first = await call('GET', '/api/workflows?range=24h&sort=steps')
    expect(first.status).toBe(200)
    expect(applied(first).sort).toEqual({ field: 'steps', direction: 'desc', cap: sortCap })
  })

  it('pages a sorted list by offset through the endpoint and ends exactly at the cap', async () => {
    const first = await call('GET', '/api/workflows?range=24h&sort=name&dir=desc')
    expect(ids(first)).toHaveLength(50)
    expect(first.json.next).toBeNull()
    expect(first.json.nextOffset).toBe(50)
    const every = await everyPage('/api/workflows?range=24h&sort=name&dir=desc')
    expect(every.pages).toBe(2)
    expect(every.ids).toHaveLength(sortCap)
    expect(new Set(every.ids).size).toBe(sortCap)
  })

  it('leaves the default order and its cursor alone when no sort is asked for', async () => {
    const reply = await call('GET', '/api/workflows?range=24h')
    expect(applied(reply).sort).toBeNull()
    expect(reply.json.next).not.toBeNull()
    expect(reply.json.nextOffset).toBeNull()
    expect(ids(reply).slice(0, 3)).toEqual(['dir\\one', 'dir-two', 'hour-repay'])
  })

  it('accepts an offset below the cap and refuses the cap itself, a cursor and a bad number', async () => {
    expect(
      (await call('GET', `/api/workflows?range=24h&sort=name&after=${sortCap - 1}`)).status,
    ).toBe(200)
    for (const after of [String(sortCap), '1:x', '-1', '1.5', '01']) {
      const reply = await call(
        'GET',
        `/api/workflows?range=24h&sort=name&after=${encodeURIComponent(after)}`,
      )
      expect(reply.status, `after=${after}`).toBe(400)
    }
  })

  it('refuses an unknown column and a direction without a sort', async () => {
    expect((await call('GET', '/api/workflows?sort=created')).status).toBe(400)
    expect((await call('GET', '/api/workflows?dir=asc')).status).toBe(400)
  })
})

describe('prefix search through the list endpoint, with prefix indexes', () => {
  beforeAll(() => setPrefixIndexes(true))

  it('returns exactly the matching rows at seven days', async () => {
    const reply = await call('GET', '/api/workflows?range=7d&search=pay&total=1')
    expect(reply.status).toBe(200)
    expect(ids(reply).sort()).toEqual(['week-pay-1', 'week-pay-2'])
    expect(reply.json.total).toEqual({ count: 2, capped: false })
    expect(applied(reply).search).toEqual({ text: 'pay', mode: 'prefix' })
    expect(applied(reply).bounded).toBe(false)
    expect(applied(reply).searchBounded).toBe(false)
  })

  it('searches by the start of an id at seven days', async () => {
    const reply = await call('GET', '/api/workflows?range=7d&search=week-')
    expect(ids(reply).sort()).toEqual(['week-other', 'week-pay-1', 'week-pay-2', 'week-repay'])
  })

  it('matches a backslash in the search as a backslash', async () => {
    const prefix = await call(
      'GET',
      `/api/workflows?range=24h&search=${encodeURIComponent('dir\\')}`,
    )
    expect(ids(prefix)).toEqual(['dir\\one'])
    const contains = await call(
      'GET',
      `/api/workflows?range=1h&search=${encodeURIComponent('\\sub')}&match=contains`,
    )
    expect(ids(contains)).toEqual(['dir\\one'])
  })

  it('counts only the matching rows in the facets', async () => {
    const reply = await call('GET', '/api/workflow-facets?range=7d&search=pay')
    expect(reply.status).toBe(200)
    const name = (
      reply.json.facets as Record<string, { values: { value: string; count: number }[] }>
    ).name
    expect(name?.values.map((entry) => entry.value).sort()).toEqual(['pay-monthly', 'pay-weekly'])
  })
})

describe('prefix search through the list endpoint, without prefix indexes', () => {
  beforeAll(() => setPrefixIndexes(false))

  it('bounds the name and id prefix by rows, keeps the range and says so', async () => {
    const reply = await call('GET', '/api/workflows?range=7d&search=pay&total=1')
    expect(reply.status).toBe(200)
    expect(applied(reply).searchBounded).toBe(true)
    expect(applied(reply).bounded).toBe(false)
    expect(applied(reply)).toMatchObject({ toMs: expect.any(Number) })
    expect(ids(reply)).toEqual(['week-pay-2', 'week-pay-1'])
    expect(reply.json.total).toEqual({ count: 2, capped: false })
  })

  it('finds a complete workflow id at any range', async () => {
    const reply = await call('GET', '/api/workflows?range=7d&search=week-pay-1&total=1')
    expect(ids(reply)).toEqual(['week-pay-1'])
    expect(reply.json.total).toEqual({ count: 1, capped: false })
    expect(applied(reply).searchBounded).toBe(true)
  })

  it('does not list a workflow twice when its id is also a prefix of its own name', async () => {
    const reply = await call('GET', '/api/workflows?range=7d&search=cap-069')
    expect(ids(reply)).toEqual(['cap-069'])
  })

  it.each([
    ['24h', ['hour-repay', 'hour-contains-old']],
    ['7d', ['hour-repay', 'hour-contains-old', 'week-repay']],
  ])('finds the prefix rows of the whole range at %s', async (range, expected) => {
    const reply = await call('GET', `/api/workflows?range=${range}&search=repay`)
    expect(ids(reply)).toEqual(expected)
    expect(applied(reply).searchBounded).toBe(true)
  })

  it('bounds a range of 1 hour or less by rows as well', async () => {
    const reply = await call('GET', '/api/workflows?range=1h&search=repay')
    expect(applied(reply).searchBounded).toBe(true)
    expect(ids(reply)).toEqual(['hour-repay'])
  })

  it('bounds the facets the same way', async () => {
    const reply = await call('GET', '/api/workflow-facets?range=7d&search=pay')
    expect((reply.json.applied as Applied).searchBounded).toBe(true)
    const name = (reply.json.facets as Record<string, { values: unknown[] }>).name
    expect(name?.values).toEqual([
      { value: 'pay-monthly', count: 1, capped: false },
      { value: 'pay-weekly', count: 1, capped: false },
    ])
  })

  it('lifts the bound once a name index and an id index with a prefix class exist', async () => {
    await setPrefixIndexes(true)
    const reply = await call('GET', '/api/workflows?range=7d&search=pay')
    expect(applied(reply).searchBounded).toBe(false)
    expect(ids(reply).sort()).toEqual(['week-pay-1', 'week-pay-2'])
    await setPrefixIndexes(false)
  })
})

describe('contains-search through the list endpoint', () => {
  it('finds the text inside a name within the last hour', async () => {
    const reply = await call('GET', '/api/workflows?range=1h&search=pay&match=contains')
    expect(reply.status).toBe(200)
    expect(ids(reply)).toEqual(['hour-repay'])
  })

  it.each(['24h', '7d'])('refuses the %s range and says why', async (range) => {
    const reply = await call('GET', `/api/workflows?range=${range}&search=pay&match=contains`)
    expect(reply.status).toBe(400)
    expect(reply.json.error).toBe('bad_request')
    expect(String(reply.json.message)).toMatch(/limited to the last 1 hour/)
  })

  it('refuses a custom range longer than an hour and accepts one of an hour or less', async () => {
    const to = Date.now()
    const long = await call(
      'GET',
      `/api/workflows?range=custom&from=${to - 2 * hour}&to=${to}&search=pay&match=contains`,
    )
    expect(long.status).toBe(400)
    const short = await call(
      'GET',
      `/api/workflows?range=custom&from=${to - hour}&to=${to}&search=pay&match=contains`,
    )
    expect(short.status).toBe(200)
  })

  it('is refused at 24 hours even when the name has an index', async () => {
    await data.admin((client) =>
      client.query('CREATE INDEX idx_name_created ON dbos.workflow_status (name, created_at)'),
    )
    const reply = await call('GET', '/api/workflows?range=24h&search=pay&match=contains')
    expect(reply.status).toBe(400)
    await data.admin((client) => client.query('DROP INDEX dbos.idx_name_created'))
  })

  it('says in every list reply whether the trigram index exists', async () => {
    expect(applied(await call('GET', '/api/workflows?range=1h')).trigramIndex).toBe(false)
  })

  it('names the recipe when it refuses a longer range', async () => {
    const reply = await call('GET', '/api/workflows?range=7d&search=pay&match=contains')
    expect(String(reply.json.message)).toContain('docs/index-recipes.md')
  })

  it('does not refuse a prefix search at 24 hours, it bounds it by rows', async () => {
    const reply = await call('GET', '/api/workflows?range=24h&search=pay')
    expect(reply.status).toBe(200)
    expect(applied(reply).searchBounded).toBe(true)
  })

  it('refuses contains-search in the facets at a range over an hour like the list does', async () => {
    const reply = await call('GET', '/api/workflow-facets?range=24h&search=pay&match=contains')
    expect(reply.status).toBe(400)
  })
})

describe('contains-search through the list endpoint, with the trigram index', () => {
  const recheck = async () =>
    expect((await call('POST', '/api/index-coverage/recheck')).status).toBe(200)

  beforeAll(async () => {
    await data.admin(async (client) => {
      await client.query('CREATE EXTENSION pg_trgm')
      await client.query(
        'CREATE INDEX "any name at all" ON dbos.workflow_status USING gin (name gin_trgm_ops)',
      )
    })
    await recheck()
  })

  afterAll(async () => {
    await data.admin((client) => client.query('DROP INDEX dbos."any name at all"'))
    await recheck()
  })

  it('finds, counts and sorts the matches of seven days', async () => {
    const path = '/api/workflows?range=7d&search=PAY&match=contains&total=1'
    const reply = await call('GET', path)
    expect(reply.status).toBe(200)
    expect(ids(reply)).toEqual([
      'hour-repay',
      'hour-contains-old',
      'week-repay',
      'week-pay-2',
      'week-pay-1',
    ])
    expect(reply.json.total).toEqual({ count: 5, capped: false })
    expect(applied(reply)).toMatchObject({
      trigramIndex: true,
      bounded: false,
      searchBounded: false,
      search: { text: 'PAY', mode: 'contains' },
    })
    const sorted = await call('GET', `${path}&sort=name`)
    expect(ids(sorted)).toEqual([
      'week-pay-2',
      'week-pay-1',
      'hour-repay',
      'hour-contains-old',
      'week-repay',
    ])
  })

  it('counts the same matches in the facets', async () => {
    const reply = await call('GET', '/api/workflow-facets?range=7d&search=pay&match=contains')
    expect(reply.status).toBe(200)
    const name = (reply.json.facets as Record<string, { values: { value: string }[] }>).name
    expect(name?.values.map((entry) => entry.value).sort()).toEqual([
      'pay-monthly',
      'pay-weekly',
      'repay-card',
      'repay-old',
      'repay-weekly',
    ])
  })

  it.each(['pa', '---'])('refuses %j over an hour in the list and the facets', async (text) => {
    for (const path of ['workflows', 'workflow-facets']) {
      const reply = await call('GET', `/api/${path}?range=7d&search=${text}&match=contains`)
      expect(reply.status, path).toBe(400)
      expect(String(reply.json.message), path).toContain('letters (a to z) or digits in a row')
    }
    const short = await call('GET', `/api/workflows?range=1h&search=${text}&match=contains`)
    expect(short.status).toBe(200)
  })
})

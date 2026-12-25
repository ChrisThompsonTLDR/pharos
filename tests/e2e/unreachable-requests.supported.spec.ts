import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { FixtureHandle } from '../harness/config.ts'
import { api, loadStack, type Signed, signInApi, urlWithDatabase, withClient } from './support.ts'

const stack = loadStack()
const tag = randomBytes(4).toString('hex')
const clone = `unr_${tag}`
const connectionName = `unreachable-${tag}`
const hour = 3_600_000
const day = 24 * hour
const workflowName = `unr.${tag}`
const newId = `unr-${tag}-new`
const oldId = `unr-${tag}-old`

let fixture: FixtureHandle
let admin: Signed
let connectionId = ''

const adminFor = (database: string) => urlWithDatabase(stack.adminUrl, database)

type Applied = {
  fromMs: number
  toMs: number
  bounded: boolean
  limitedBy: string[]
  searchBounded: boolean
  sort: { cap: number } | null
}

async function list(query: string) {
  const answer = await api(admin, 'GET', `/api/workflows?${query}`)
  return {
    ...answer,
    applied: answer.json.applied as Applied,
    ids: ((answer.json.workflows ?? []) as { id: string }[]).map((workflow) => workflow.id),
  }
}

test.beforeAll(async () => {
  const id = test.info().project.name.replace(/^ui-supported-/, '')
  const found = stack.fixtures.find((f) => f.id === id)
  if (found === undefined) throw new Error(`the stack has no fixture ${id}`)
  fixture = found
  const startedAt = Date.now()
  await withClient(stack.adminUrl, (c) =>
    c.query(`create database "${clone}" template "${fixture.frozenDatabase}"`),
  )
  await withClient(adminFor(clone), async (c) => {
    for (const [workflowId, createdAt] of [
      [newId, startedAt - 5 * 60_000],
      [oldId, startedAt - 72 * hour],
    ] as const) {
      await c.query(
        `insert into dbos.workflow_status
           (workflow_uuid, status, name, application_version, application_name, executor_id,
            created_at, updated_at)
         values ($1, 'SUCCESS', $2, $3, $4, $5, $6, $6)`,
        [workflowId, workflowName, `ver-${tag}`, `app-${tag}`, `exec-${tag}`, createdAt],
      )
    }
  })
  const uiBase = fixture.uiUrl.replace(/\.localhost(?=:)/, '')
  admin = await signInApi(uiBase, stack.uiAdmin)
  const saved = await api(admin, 'POST', '/api/connections', {
    name: connectionName,
    readUrl: urlWithDatabase(fixture.frozenReadOnlyUrl, clone),
    writeUrl: urlWithDatabase(fixture.frozenWriteUrl, clone),
  })
  if (saved.status !== 201) throw new Error(`the connection was not saved: ${saved.text}`)
  connectionId = String(saved.json.id)
  const active = await api(admin, 'PUT', '/api/active-connection', { id: connectionId })
  if (active.status !== 200) throw new Error(`the connection was not activated: ${active.text}`)
})

test.afterAll(async () => {
  if (connectionId !== '') await api(admin, 'DELETE', `/api/connections/${connectionId}`)
  await withClient(stack.adminUrl, (c) =>
    c.query(`drop database if exists "${clone}" with (force)`),
  )
})

test.describe('requests the interface must never be able to send', () => {
  test('a contains search over more than 1 hour is refused with 400', async () => {
    for (const range of ['24h', '7d']) {
      const refused = await api(
        admin,
        'GET',
        `/api/workflows?range=${range}&search=zzz&match=contains`,
      )
      expect(refused.status, `list ${range}`).toBe(400)
      expect(String(refused.json.message)).toContain('limited to the last 1 hour')
      const facets = await api(
        admin,
        'GET',
        `/api/workflow-facets?range=${range}&search=zzz&match=contains`,
      )
      expect(facets.status, `facets ${range}`).toBe(400)
      expect(String(facets.json.message)).toContain('limited to the last 1 hour')
    }
    const allowed = await api(admin, 'GET', '/api/workflows?range=1h&search=zzz&match=contains')
    expect(allowed.status).toBe(200)
  })

  test('a contains search over 7 days is accepted with the trigram index, and refused for a text it cannot serve', async () => {
    const recheck = async () =>
      expect((await api(admin, 'POST', '/api/index-coverage/recheck')).status).toBe(200)
    await withClient(urlWithDatabase(stack.adminUrl, clone), async (c) => {
      await c.query('create extension if not exists pg_trgm')
      await c.query(
        'create index e2e_trigram on dbos.workflow_status using gin (name gin_trgm_ops)',
      )
    })
    try {
      await recheck()
      for (const path of ['workflows', 'workflow-facets']) {
        const served = await api(admin, 'GET', `/api/${path}?range=7d&search=zzz&match=contains`)
        expect(served.status, path).toBe(200)
        const refused = await api(admin, 'GET', `/api/${path}?range=7d&search=zz&match=contains`)
        expect(refused.status, path).toBe(400)
        expect(String(refused.json.message), path).toContain('digits in a row')
      }
    } finally {
      await withClient(urlWithDatabase(stack.adminUrl, clone), (c) =>
        c.query('drop index dbos.e2e_trigram'),
      )
      await recheck()
    }
  })

  test('an unindexed filter over 7 days and over a custom year is bounded by rows and keeps its range', async () => {
    const now = Date.now()
    const year = 365 * day
    const queries = [
      { query: `range=7d&name=${workflowName}`, span: 7 * day },
      {
        query: `range=custom&from=${now - year}&to=${now + 60_000}&name=${workflowName}`,
        span: year + 60_000,
      },
    ]
    for (const { query, span } of queries) {
      const answer = await list(query)
      expect(answer.status, query).toBe(200)
      expect(answer.applied.bounded, query).toBe(true)
      expect(answer.applied.limitedBy, query).toContain('name')
      expect(answer.applied.toMs - answer.applied.fromMs, query).toBe(span)
      expect(answer.ids.sort(), query).toEqual([newId, oldId].sort())
      const facets = await api(admin, 'GET', `/api/workflow-facets?${query}`)
      expect(facets.status, query).toBe(200)
      const applied = facets.json.applied as Applied
      expect(applied.bounded, query).toBe(true)
      expect(applied.toMs - applied.fromMs, query).toBe(span)
    }
  })

  test('a sorted list at an offset at or past the cap is refused', async () => {
    const first = await list('sort=name')
    expect(first.status).toBe(200)
    const cap = first.applied.sort?.cap
    expect(typeof cap).toBe('number')
    for (const offset of [cap as number, (cap as number) + 1]) {
      const refused = await api(admin, 'GET', `/api/workflows?sort=name&after=${offset}`)
      expect(refused.status, `offset ${offset}`).toBe(400)
      expect(String(refused.json.message)).toContain('below the sort cap of')
    }
    const steps = await list('sort=steps')
    expect(steps.applied.sort?.cap).toBe(1000)
    const refusedSteps = await api(admin, 'GET', '/api/workflows?sort=steps&after=1000')
    expect(refusedSteps.status).toBe(400)
    expect(String(refusedSteps.json.message)).toContain('below the sort cap of 1000')
  })

  test('a prefix search over 7 days is bounded by rows and keeps its range', async () => {
    const prefixed = await list(`range=7d&search=unr-${tag}`)
    expect(prefixed.status).toBe(200)
    expect(prefixed.applied.searchBounded).toBe(true)
    expect(prefixed.applied.toMs - prefixed.applied.fromMs).toBe(7 * day)
    expect(prefixed.ids.sort()).toEqual([newId, oldId].sort())
    const exact = await list(`range=7d&search=${oldId}`)
    expect(exact.status).toBe(200)
    expect(exact.ids).toEqual([oldId])
  })

  test('a request for every workflow with no time range is refused', async () => {
    for (const range of ['all', 'all-time', 'none']) {
      const refused = await api(admin, 'GET', `/api/workflows?range=${range}`)
      expect(refused.status, range).toBe(400)
      expect(String(refused.json.message)).toContain('range must be one of')
    }
    const open = await api(admin, 'GET', '/api/workflows?range=custom')
    expect(open.status).toBe(400)
    expect(String(open.json.message)).toContain('needs both from and to')
  })
})

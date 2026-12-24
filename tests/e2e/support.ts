import pg from 'pg'
import type { FixtureHandle, StackHandle } from '../harness/config.ts'

export function loadStack(): StackHandle {
  const raw = process.env.E2E_STACK
  if (raw === undefined || raw === '') throw new Error('E2E_STACK is not set')
  return JSON.parse(raw)
}

export async function withClient<T>(
  url: string,
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

export async function query<T extends pg.QueryResultRow>(
  url: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  return withClient(url, async (c) => (await c.query<T>(sql, params)).rows)
}

export async function pollStatus(
  fixture: FixtureHandle,
  workflowId: string,
  wanted: string,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let status = 'missing'
  while (Date.now() < deadline) {
    const rows = await query<{ status: string }>(
      fixture.readOnlyUrl,
      'select status from dbos.workflow_status where workflow_uuid = $1',
      [workflowId],
    )
    status = rows[0]?.status ?? 'missing'
    if (status === wanted) return status
    await new Promise((r) => setTimeout(r, 500))
  }
  return status
}

export function urlWithDatabase(url: string, database: string): string {
  const copy = new URL(url)
  copy.pathname = `/${database}`
  return copy.toString()
}

export type Signed = { baseUrl: string; cookie: string; csrfToken: string }

export async function signInApi(
  baseUrl: string,
  who: { username: string; password: string },
): Promise<Signed> {
  const csrf = await fetch(`${baseUrl}/api/auth/csrf`)
  const loginCookie = (csrf.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, cookie: loginCookie },
    body: JSON.stringify(who),
  })
  if (response.status !== 200) throw new Error(`sign-in answered HTTP ${response.status}`)
  const cookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
  const body = (await response.json()) as { csrfToken: string }
  return { baseUrl, cookie, csrfToken: body.csrfToken }
}

export type ApiResult = { status: number; text: string; json: Record<string, unknown> }

export async function api(
  who: Signed,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResult> {
  const response = await fetch(`${who.baseUrl}${path}`, {
    method,
    headers: {
      cookie: who.cookie,
      accept: 'application/json',
      'x-csrf-token': who.csrfToken,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
  const text = await response.text()
  return { status: response.status, text, json: text.startsWith('{') ? JSON.parse(text) : {} }
}

export async function fingerprint(adminDatabaseUrl: string): Promise<string> {
  return withClient(adminDatabaseUrl, async (client) => {
    const tables = await client.query<{ relname: string }>(
      `select c.relname from pg_class c where c.relnamespace = 'dbos'::regnamespace and c.relkind = 'r' order by 1`,
    )
    const parts: string[] = []
    for (const { relname } of tables.rows) {
      const hash = await client.query<{ h: string }>(
        `select md5(coalesce(string_agg(t::text || '/' || t.xmin::text || '/' || t.xmax::text, '|' order by t::text), '')) as h from dbos."${relname}" t`,
      )
      parts.push(`${relname}=${hash.rows[0]?.h}`)
    }
    const catalog = await client.query<{ h: string }>(
      `select md5(string_agg(c.oid::text || c.relname || coalesce(c.relacl::text, ''), ',' order by c.oid)) as h
         from pg_class c where c.relnamespace = 'dbos'::regnamespace`,
    )
    return `${parts.join(';')};catalog=${catalog.rows[0]?.h}`
  })
}

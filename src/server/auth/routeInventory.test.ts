import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classify, type Requirement } from './policy'

const srcDir = join(import.meta.dirname, '..', '..')
const repoDir = join(srcDir, '..')
const routesDir = join(srcDir, 'routes')

type Route = { method: string; path: string; file: string }

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return sourceFiles(path)
    }
    return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : []
  })
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return routeFiles(path)
    }
    return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : []
  })
}

const httpMethods = /\b(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|ANY)\s*:/g

function inventory(): Route[] {
  const routes: Route[] = []
  for (const file of routeFiles(routesDir)) {
    const source = readFileSync(file, 'utf8')
    const name = relative(routesDir, file)
    if (name === '__root.tsx') {
      if (/\bserver\s*:|\bhandlers\b/.test(source)) {
        throw new Error('__root.tsx declares server handlers, which this test does not read')
      }
      continue
    }
    const path = /createFileRoute\('([^']+)'\)/.exec(source)?.[1]
    if (path === undefined) {
      throw new Error(`${name} declares no file route`)
    }
    const mentionsHandlers = /\bhandlers\b|\bserver\s*:/.test(source)
    const handlers = /server:\s*\{\s*handlers:\s*\{([\s\S]*)\}/.exec(source)?.[1]
    if (mentionsHandlers && handlers === undefined) {
      throw new Error(
        `${name} declares server handlers in a form this test cannot read; write them as server: { handlers: { GET: ... } }`,
      )
    }
    if (/\bmiddleware\s*:/.test(source)) {
      throw new Error(`${name} declares route middleware, which this test does not read`)
    }
    const methods =
      handlers === undefined
        ? ['GET']
        : [...handlers.matchAll(httpMethods)].map((match) => match[1] as string)
    if (methods.length === 0) {
      throw new Error(`${name} has server handlers this test cannot read`)
    }
    if (methods.includes('ANY')) {
      throw new Error(
        `${name} has an ANY handler: name each method, so the policy and this test see it`,
      )
    }
    for (const method of methods) {
      routes.push({ method, path, file: name })
    }
  }
  return routes
}

const publicRoute: Requirement = { public: true }
const viewer: Requirement = { role: 'viewer' }
const operator: Requirement = { role: 'operator' }
const admin: Requirement = { role: 'admin' }

const expected: Record<string, Requirement | Record<string, Requirement>> = {
  'GET /': viewer,
  'GET /account': viewer,
  'GET /audit-log': admin,
  'GET /connections': admin,
  'GET /design': viewer,
  'GET /executors': viewer,
  'GET /health': publicRoute,
  'GET /login': publicRoute,
  'GET /queues': viewer,
  'GET /schedules': viewer,
  'GET /users': admin,
  'GET /workflows': viewer,
  'GET /api/active-connection/gate': viewer,
  'PUT /api/active-connection': viewer,
  'GET /api/audit/': admin,
  'GET /api/audit/chain': admin,
  'GET /api/auth/csrf': publicRoute,
  'POST /api/auth/login': publicRoute,
  'POST /api/auth/logout': viewer,
  'POST /api/auth/password': viewer,
  'GET /api/auth/oidc/login': publicRoute,
  'GET /api/auth/oidc/callback': publicRoute,
  'GET /api/auth/session': publicRoute,
  'POST /api/bulk-actions/$action/scope': { cancel: operator, resume: operator, delete: admin },
  'POST /api/bulk-actions/$action/start': { cancel: operator, resume: operator, delete: admin },
  'GET /api/bulk-actions/run': operator,
  'POST /api/bulk-actions/run/stop': operator,
  'GET /api/connections/': viewer,
  'POST /api/connections/': admin,
  'GET /api/connections/$id': admin,
  'PUT /api/connections/$id': admin,
  'DELETE /api/connections/$id': admin,
  'POST /api/connections/$id/check': admin,
  'GET /api/executors/': viewer,
  'POST /api/index-coverage/recheck': viewer,
  'GET /api/overview/$panel': viewer,
  'GET /api/queue-actions/delete-scope': admin,
  'POST /api/queue-actions/delete': admin,
  'POST /api/queue-actions/register': admin,
  'GET /api/queues/': viewer,
  'POST /api/schedule-actions/backfill': operator,
  'GET /api/schedule-actions/context': viewer,
  'POST /api/schedule-actions/create': admin,
  'POST /api/schedule-actions/delete': admin,
  'POST /api/schedule-actions/pause': operator,
  'POST /api/schedule-actions/resume': operator,
  'POST /api/schedule-actions/trigger': operator,
  'POST /api/schedule-actions/update': admin,
  'GET /api/schedules/': viewer,
  'GET /api/users/': admin,
  'POST /api/users/': admin,
  'PATCH /api/users/$id': admin,
  'DELETE /api/users/$id': admin,
  'GET /api/workflow-actions/cancel-scope': viewer,
  'POST /api/workflow-actions/cancel': operator,
  'GET /api/workflow-actions/delete-scope': admin,
  'POST /api/workflow-actions/delete': admin,
  'GET /api/workflow-actions/enqueue': viewer,
  'POST /api/workflow-actions/enqueue': operator,
  'GET /api/workflow-actions/fork': viewer,
  'POST /api/workflow-actions/fork': operator,
  'GET /api/workflow-actions/resume': viewer,
  'POST /api/workflow-actions/resume': operator,
  'GET /api/workflow-actions/rewind': viewer,
  'POST /api/workflow-actions/rewind': operator,
  'POST /api/workflow-actions/send': operator,
  'GET /api/workflow-communication': viewer,
  'GET /api/workflow-communication-value': viewer,
  'GET /api/workflow-detail': viewer,
  'GET /api/workflow-facets': viewer,
  'GET /api/workflow-payload-load': viewer,
  'GET /api/workflow-payloads': viewer,
  'GET /api/workflow-related': viewer,
  'GET /api/workflow-steps': viewer,
  'GET /api/workflows/': viewer,
}

function concrete(path: string, param: string | undefined): string {
  return path
    .replace('$action', param ?? 'missing')
    .replace('$id', '7')
    .replace('$panel', 'status-counts')
}

function strictness(requirement: Requirement): number {
  if ('public' in requirement) {
    return 0
  }
  if ('refuse' in requirement) {
    return 4
  }
  return { viewer: 1, operator: 2, admin: 3 }[requirement.role]
}

function variants(path: string): string[] {
  const bare = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
  const encoded = bare.replace(/[a-z]/, (letter) => `%${letter.charCodeAt(0).toString(16)}`)
  return [
    bare,
    bare === '/' ? '/' : `${bare}/`,
    bare.toUpperCase(),
    encoded,
    bare.replace(/^\//, '//'),
    `/x/..${bare}`,
  ]
}

const routes = inventory()

describe('every server route and page has a stated role in the policy', () => {
  it('finds the route files, so an empty scan cannot pass', () => {
    expect(routes.length).toBeGreaterThan(60)
  })

  it('lists exactly the routes the app serves: a new route needs a row here', () => {
    expect(routes.map((route) => `${route.method} ${route.path}`).sort()).toEqual(
      Object.keys(expected).sort(),
    )
  })

  it.each(routes)('$method $path ($file) gets its expected role', ({ method, path }) => {
    const want = expected[`${method} ${path}`]
    const cases: [string | undefined, Requirement][] =
      want !== undefined && !('public' in want) && !('role' in want)
        ? Object.entries(want)
        : [[undefined, want as Requirement]]
    for (const [param, requirement] of cases) {
      const declared = concrete(path, param)
      expect({ declared, got: classify(method, declared) }).toEqual({
        declared,
        got: requirement,
      })
      for (const variant of variants(declared)) {
        const got = classify(method, variant)
        expect({ variant, atLeast: strictness(got) >= strictness(requirement) }).toEqual({
          variant,
          atLeast: true,
        })
      }
    }
  })

  it('leaves no route public beyond the sign-in surface and the health check', () => {
    const open = routes
      .filter((route) => 'public' in classify(route.method, route.path))
      .map((route) => `${route.method} ${route.path}`)
      .sort()
    expect(open).toEqual([
      'GET /api/auth/csrf',
      'GET /api/auth/oidc/callback',
      'GET /api/auth/oidc/login',
      'GET /api/auth/session',
      'GET /health',
      'GET /login',
      'POST /api/auth/login',
    ])
  })

  it('keeps a write to any route admin-only unless the policy names it', () => {
    for (const route of routes) {
      for (const method of ['PUT', 'PATCH', 'DELETE', 'POST']) {
        if (expected[`${method} ${route.path}`] !== undefined) {
          continue
        }
        const path = concrete(route.path, 'cancel')
        const got = classify(method, path)
        const listed = method === 'PUT' && path === '/api/active-connection'
        expect({ method, path, got }).toEqual({ method, path, got: listed ? viewer : admin })
      }
    }
  })
})

describe('no request reaches the app around the gate', () => {
  it('has no server function, whose /_serverFn/ route the policy does not list', () => {
    const files = sourceFiles(srcDir)
    expect(files.length).toBeGreaterThan(100)
    const using = files.filter((file) => /\bcreateServerFn\b/.test(readFileSync(file, 'utf8')))
    expect(using.map((file) => relative(srcDir, file))).toEqual([])
  })

  it('gives Nitro only the startup plugin: no handlers, routes or server directory of its own', () => {
    const config = readFileSync(join(repoDir, 'vite.config.ts'), 'utf8')
    const options = /nitro\(\{([^}]*)\}\)/.exec(config)?.[1]
    expect(options).toBeDefined()
    const keys = [...(options as string).matchAll(/(\w+)\s*:/g)].map((match) => match[1]).sort()
    expect(keys).toEqual(['plugins', 'traceDeps'])
    expect(config.match(/nitro\(/g)).toHaveLength(1)
    expect(readdirSync(join(srcDir, 'nitro'))).toEqual(['boot.ts'])
    for (const directory of ['server', 'routes', 'api', 'middleware']) {
      expect(readdirSync(repoDir), `a ${directory} directory at the repository root`).not.toContain(
        directory,
      )
    }
  })
})

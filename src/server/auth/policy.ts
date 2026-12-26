import { hasControlCharacter } from '../controlCharacters'

export const roles = ['viewer', 'operator', 'admin'] as const
export type Role = (typeof roles)[number]

export type Requirement = { public: true } | { role: Role } | { refuse: 'bad_path' }

export function hasRole(actual: Role, required: Role): boolean {
  return roles.indexOf(actual) >= roles.indexOf(required)
}

export function isSafeMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS'
}

const publicRoutes = new Set([
  'GET /health',
  'GET /login',
  'GET /login/',
  'GET /api/auth/csrf',
  'GET /api/auth/session',
  'POST /api/auth/login',
  'GET /api/auth/oidc/login',
  'GET /api/auth/oidc/callback',
])

const viewerWrites = new Set([
  'POST /api/auth/logout',
  'POST /api/auth/password',
  'PUT /api/active-connection',
  'POST /api/index-coverage/recheck',
])

const adminReads = [
  /^\/(audit-log|users|settings|connections)(\/|$)/,
  /^\/api\/(audit|users|settings)(\/|-|$)/,
  /^\/api\/connections\/[^/]+(\/.*)?$/,
  /^\/api\/workflow-actions\/delete-scope\/?$/,
  /^\/api\/queue-actions\/delete-scope\/?$/,
]

const operatorReads = [/^\/api\/bulk-actions\/run\/?$/]

const operatorWrites = [
  /^\/api\/bulk-actions\/(cancel|resume)\/(scope|start)$/,
  /^\/api\/bulk-actions\/run\/stop$/,
  /^\/api\/workflow-actions\/(cancel|resume|fork|rewind|enqueue|send)$/,
  /^\/api\/workflows\/[^/]+\/(cancel|resume|fork|rewind|messages)$/,
  /^\/api\/workflows\/enqueue$/,
  /^\/api\/queues\/[^/]+\/enqueue$/,
  /^\/api\/schedule-actions\/(pause|resume|trigger|backfill)\/?$/,
]

function normalizePath(pathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (/%[0-9a-f]{2}/i.test(decoded) || decoded.includes('\\') || hasControlCharacter(decoded)) {
    return null
  }
  const kept: string[] = []
  for (const segment of decoded.toLowerCase().split('/')) {
    if (segment === '..') {
      kept.pop()
    } else if (segment !== '' && segment !== '.') {
      kept.push(segment)
    }
  }
  const trailingSlash = decoded.endsWith('/') && kept.length > 0
  return `/${kept.join('/')}${trailingSlash ? '/' : ''}`
}

export function isPagePath(rawPathname: string): boolean {
  const pathname = normalizePath(rawPathname)
  return pathname !== null && !/^\/api(\/|$)/.test(pathname)
}

const workflowActionRoute = /^\/api\/workflow-actions\/([a-z]+)\/?$/
const queueActionRoute = /^\/api\/queue-actions\/(register|delete)\/?$/
const bulkActionRoute = /^\/api\/bulk-actions\/(cancel|resume|delete)\/(scope|start)\/?$/
const bulkStopRoute = /^\/api\/bulk-actions\/run\/stop\/?$/

export function workflowActionOf(method: string, rawPathname: string): string | null {
  const pathname = normalizePath(rawPathname)
  if (method !== 'POST' || pathname === null) {
    return null
  }
  const bulkAction = bulkActionRoute.exec(pathname)?.[1]
  if (bulkAction !== undefined) {
    return `bulk-${bulkAction}`
  }
  if (bulkStopRoute.test(pathname)) {
    return 'bulk-stop'
  }
  const queueAction = queueActionRoute.exec(pathname)?.[1]
  if (queueAction !== undefined) {
    return `${queueAction}_queue`
  }
  return workflowActionRoute.exec(pathname)?.[1] ?? null
}

const scheduleActionRoute =
  /^\/api\/schedule-actions\/(pause|resume|delete|trigger|backfill|update|create)\/?$/

export function scheduleActionOf(method: string, rawPathname: string): string | null {
  const pathname = normalizePath(rawPathname)
  if (method !== 'POST' || pathname === null) {
    return null
  }
  const action = scheduleActionRoute.exec(pathname)?.[1]
  return action === undefined ? null : `schedule_${action}`
}

export function classify(method: string, rawPathname: string): Requirement {
  const pathname = normalizePath(rawPathname)
  if (pathname === null) {
    return { refuse: 'bad_path' }
  }
  const key = `${method} ${pathname}`
  if (publicRoutes.has(key)) {
    return { public: true }
  }
  if ((method === 'GET' || method === 'HEAD') && adminReads.some((p) => p.test(pathname))) {
    return { role: 'admin' }
  }
  if ((method === 'GET' || method === 'HEAD') && operatorReads.some((p) => p.test(pathname))) {
    return { role: 'operator' }
  }
  if (isSafeMethod(method) || viewerWrites.has(key)) {
    return { role: 'viewer' }
  }
  if (method === 'POST' && operatorWrites.some((pattern) => pattern.test(pathname))) {
    return { role: 'operator' }
  }
  return { role: 'admin' }
}

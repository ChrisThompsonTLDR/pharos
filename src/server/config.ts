import { readFileSync } from 'node:fs'
import path from 'node:path'
import { AllowedHostsError, isLoopbackName, parseAllowedHosts } from './auth/hosts'
import { EncryptionKeyError, parseEncryptionKey } from './connections/secrets'
import {
  defaultFacetWorkMemMb,
  defaultScanRows,
  maxFacetWorkMemMb,
  maxScanRows,
  minFacetWorkMemMb,
} from './dbos/filters'
import { maxSortCap } from './dbos/listOrder'
import { legacyEnvProblem } from './legacyEnv'

const encryptionKeyName = 'PHAROS_ENCRYPTION_KEY'
const maxTimeoutSeconds = 2_147_483
export const maxBulkCap = 100_000
const maxSessionIdleHours = 87_600
const allowedHostsName = 'PHAROS_ALLOWED_HOSTS'
const noAuthListenAllName = 'PHAROS_NO_AUTH_LISTEN_ALL'

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export const authModes = ['local', 'oidc', 'insecure-no-auth'] as const
export type AuthMode = (typeof authModes)[number]

const integerSettings = {
  statementTimeoutSeconds: {
    env: 'PHAROS_STATEMENT_TIMEOUT_SECONDS',
    default: 10,
    max: maxTimeoutSeconds,
  },
  actionTimeoutSeconds: {
    env: 'PHAROS_ACTION_TIMEOUT_SECONDS',
    default: 30,
    max: maxTimeoutSeconds,
  },
  poolSize: { env: 'PHAROS_POOL_SIZE', default: 5 },
  pollListSeconds: { env: 'PHAROS_POLL_LIST_SECONDS', default: 5, max: maxTimeoutSeconds },
  pollDetailSeconds: { env: 'PHAROS_POLL_DETAIL_SECONDS', default: 2, max: maxTimeoutSeconds },
  pollOverviewSeconds: {
    env: 'PHAROS_POLL_OVERVIEW_SECONDS',
    default: 30,
    max: maxTimeoutSeconds,
  },
  indexRecheckSeconds: {
    env: 'PHAROS_INDEX_RECHECK_SECONDS',
    default: 300,
    max: maxTimeoutSeconds,
  },
  sessionIdleTimeoutHours: {
    env: 'PHAROS_SESSION_IDLE_TIMEOUT_HOURS',
    default: 8,
    max: maxSessionIdleHours,
  },
  sessionMaxHours: {
    env: 'PHAROS_SESSION_MAX_HOURS',
    default: 168,
    max: maxSessionIdleHours,
  },
  bulkCap: { env: 'PHAROS_BULK_CAP', default: 10_000, max: maxBulkCap },
  sortCap: { env: 'PHAROS_SORT_CAP', default: 10_000, max: maxSortCap },
  scanRows: { env: 'PHAROS_SCAN_ROWS', default: defaultScanRows, max: maxScanRows },
  facetWorkMemMb: {
    env: 'PHAROS_FACET_WORK_MEM_MB',
    default: defaultFacetWorkMemMb,
    min: minFacetWorkMemMb,
    max: maxFacetWorkMemMb,
  },
} as const

type IntegerSettingName = keyof typeof integerSettings

export type FirstAdmin = { username: string; password: string }

export const oidcCallbackPath = '/api/auth/oidc/callback'

export type OidcSettings = {
  issuer: string
  clientId: string
  clientSecret: string
  redirectUrl: string
  allowInsecureHttp: boolean
  adminSubjects: string[]
}

export type Config = {
  storeUrl: string
  migrateUrl: string | undefined
  authMode: AuthMode
  firstAdmin: FirstAdmin | undefined
  encryptionKey: Buffer
  oidc: OidcSettings | undefined
  allowedHosts: string[]
  sslRootCertDir: string | undefined
} & Record<IntegerSettingName, number>

export type Env = Record<string, string | undefined>

function isSet(value: string | undefined): value is string {
  return value !== undefined && value !== ''
}

function readOptionalSecret(env: Env, name: string): string | undefined {
  const value = env[name]
  const filePath = env[`${name}_FILE`]
  if (isSet(value) && isSet(filePath)) {
    throw new ConfigError(`${name} and ${name}_FILE are both set; set only one`)
  }
  if (isSet(filePath)) {
    let content: string
    try {
      content = readFileSync(filePath, 'utf8').trim()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new ConfigError(`${name}_FILE points to ${filePath}, which cannot be read: ${reason}`)
    }
    if (content === '') {
      throw new ConfigError(`${name}_FILE points to ${filePath}, which is empty`)
    }
    return content
  }
  return isSet(value) ? value : undefined
}

function readSecret(env: Env, name: string): string {
  const value = readOptionalSecret(env, name)
  if (value === undefined) {
    throw new ConfigError(`${name} is required (or set ${name}_FILE to a file that holds it)`)
  }
  return value
}

function readFirstAdmin(env: Env): FirstAdmin | undefined {
  const username = env.PHAROS_ADMIN_USERNAME
  const password = readOptionalSecret(env, 'PHAROS_ADMIN_PASSWORD')
  if (!isSet(username) && password === undefined) {
    return undefined
  }
  if (!isSet(username) || password === undefined) {
    throw new ConfigError(
      'PHAROS_ADMIN_USERNAME and PHAROS_ADMIN_PASSWORD (or PHAROS_ADMIN_PASSWORD_FILE) must be set together',
    )
  }
  return { username, password }
}

function readRequired(env: Env, name: string): string {
  const value = env[name]
  if (!isSet(value)) {
    throw new ConfigError(`${name} is required when PHAROS_AUTH_MODE is oidc`)
  }
  return value
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

function readBoolean(env: Env, name: string): boolean {
  const value = env[name]
  if (!isSet(value)) {
    return false
  }
  if (value !== 'true' && value !== 'false') {
    throw new ConfigError(`${name} must be true or false`)
  }
  return value === 'true'
}

function readOidc(env: Env): OidcSettings {
  const issuer = readRequired(env, 'PHAROS_OIDC_ISSUER')
  const clientId = readRequired(env, 'PHAROS_OIDC_CLIENT_ID')
  const clientSecret = readSecret(env, 'PHAROS_OIDC_CLIENT_SECRET')
  const redirectUrl = readRequired(env, 'PHAROS_OIDC_REDIRECT_URL')
  const allowInsecureHttp = readBoolean(env, 'PHAROS_OIDC_ALLOW_INSECURE_HTTP')
  const issuerUrl = parseUrl(issuer)
  if (issuerUrl === undefined || !/^https?:$/.test(issuerUrl.protocol)) {
    throw new ConfigError('PHAROS_OIDC_ISSUER must be an absolute https url')
  }
  if (issuerUrl.protocol !== 'https:' && !allowInsecureHttp) {
    throw new ConfigError(
      'PHAROS_OIDC_ISSUER must be an https url; set PHAROS_OIDC_ALLOW_INSECURE_HTTP=true only for a provider on a trusted private network',
    )
  }
  const redirect = parseUrl(redirectUrl)
  if (redirect === undefined || !/^https?:$/.test(redirect.protocol)) {
    throw new ConfigError('PHAROS_OIDC_REDIRECT_URL must be an absolute http or https url')
  }
  if (redirect.pathname !== oidcCallbackPath || redirect.search !== '' || redirect.hash !== '') {
    throw new ConfigError(
      `PHAROS_OIDC_REDIRECT_URL must end with ${oidcCallbackPath} and carry no query or fragment`,
    )
  }
  const adminSubjects = [
    ...new Set(
      (env.PHAROS_OIDC_ADMIN_SUBJECTS ?? '')
        .split(',')
        .map((subject) => subject.trim())
        .filter((subject) => subject !== ''),
    ),
  ]
  return { issuer, clientId, clientSecret, redirectUrl, allowInsecureHttp, adminSubjects }
}

function requirePostgresUrl(name: string, value: string): string {
  const scheme = /^(postgres|postgresql):\/\//
  if (!scheme.test(value)) {
    throw new ConfigError(`${name} must be a postgres:// or postgresql:// url`)
  }
  return value
}

function readAuthMode(env: Env): AuthMode {
  const name = 'PHAROS_AUTH_MODE'
  const allowed = authModes.join(', ')
  const value = env[name]
  if (!isSet(value)) {
    throw new ConfigError(
      `${name} is required: choose how people sign in. Allowed values: ${allowed}`,
    )
  }
  const mode = authModes.find((candidate) => candidate === value)
  if (mode === undefined) {
    throw new ConfigError(`${name} is not a known mode. Allowed values: ${allowed}`)
  }
  return mode
}

function readPositiveInteger(
  env: Env,
  name: string,
  defaultValue: number,
  max: number = Number.MAX_SAFE_INTEGER,
  min = 1,
): number {
  const value = env[name]
  if (!isSet(value)) {
    return defaultValue
  }
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new ConfigError(`${name} must be a positive integer`)
  }
  if (Number(value) < min) {
    throw new ConfigError(`${name} must be at least ${min.toLocaleString('en-US')}`)
  }
  if (Number(value) > max) {
    throw new ConfigError(`${name} must be at most ${max.toLocaleString('en-US')}`)
  }
  return Number(value)
}

function readEncryptionKey(env: Env): Buffer {
  const raw = readSecret(env, encryptionKeyName)
  try {
    return parseEncryptionKey(raw, encryptionKeyName)
  } catch (error) {
    if (error instanceof EncryptionKeyError) {
      throw new ConfigError(error.message)
    }
    throw error
  }
}

function readAllowedHosts(env: Env): string[] {
  try {
    return parseAllowedHosts(env[allowedHostsName], allowedHostsName)
  } catch (error) {
    if (error instanceof AllowedHostsError) {
      throw new ConfigError(error.message)
    }
    throw error
  }
}

function readSslRootCertDir(env: Env): string | undefined {
  const value = env.PHAROS_SSL_ROOT_CERT_DIR
  if (!isSet(value)) {
    return undefined
  }
  if (!path.isAbsolute(value)) {
    throw new ConfigError('PHAROS_SSL_ROOT_CERT_DIR must be an absolute path')
  }
  return value
}

export type BindDecision =
  | { kind: 'keep' }
  | { kind: 'loopback'; host: string }
  | { kind: 'refuse'; message: string }

export function noAuthBind(env: Env): BindDecision {
  if (env.PHAROS_AUTH_MODE !== 'insecure-no-auth') {
    return { kind: 'keep' }
  }
  let listenAll: boolean
  try {
    listenAll = readBoolean(env, noAuthListenAllName)
  } catch (error) {
    if (error instanceof ConfigError) {
      return { kind: 'refuse', message: error.message }
    }
    throw error
  }
  if (listenAll || isSet(env.NITRO_UNIX_SOCKET)) {
    return { kind: 'keep' }
  }
  const host = isSet(env.NITRO_HOST) ? env.NITRO_HOST : env.HOST
  if (!isSet(host)) {
    return { kind: 'loopback', host: '127.0.0.1' }
  }
  if (isLoopbackName(host.toLowerCase())) {
    return { kind: 'keep' }
  }
  return {
    kind: 'refuse',
    message: `PHAROS_AUTH_MODE is insecure-no-auth, which makes every caller an admin, but the server would listen on ${host}, which other machines can reach. Listen on loopback (leave HOST and NITRO_HOST unset, or set HOST=127.0.0.1), or set ${noAuthListenAllName}=true only when a container network or a firewall already limits who can reach the port.`,
  }
}

export function loadConfig(env: Env): Config {
  const legacy = legacyEnvProblem(env)
  if (legacy !== undefined) {
    throw new ConfigError(legacy)
  }
  const storeUrl = requirePostgresUrl('PHAROS_STORE_URL', readSecret(env, 'PHAROS_STORE_URL'))
  const migrateSetting = readOptionalSecret(env, 'PHAROS_STORE_MIGRATE_URL')
  const migrateUrl =
    migrateSetting === undefined
      ? undefined
      : requirePostgresUrl('PHAROS_STORE_MIGRATE_URL', migrateSetting)
  const authMode = readAuthMode(env)
  const integers = Object.fromEntries(
    Object.entries(integerSettings).map(([key, setting]) => [
      key,
      readPositiveInteger(
        env,
        setting.env,
        setting.default,
        'max' in setting ? setting.max : undefined,
        'min' in setting ? setting.min : undefined,
      ),
    ]),
  ) as Record<IntegerSettingName, number>
  const encryptionKey = readEncryptionKey(env)
  return {
    storeUrl,
    migrateUrl,
    authMode,
    firstAdmin: readFirstAdmin(env),
    oidc: authMode === 'oidc' ? readOidc(env) : undefined,
    encryptionKey,
    allowedHosts: readAllowedHosts(env),
    sslRootCertDir: readSslRootCertDir(env),
    ...integers,
  }
}

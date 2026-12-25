import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { schemaVersionSupported } from '../../src/server/dbos/window.ts'

export type SdkRelease = { sdk: string; released: string }
export type FixtureSpec = {
  id: string
  schemaVersion: number
  python: SdkRelease
  typescript: SdkRelease
}
type Manifest = { postgresImage: string; playwrightImage: string; fixtures: FixtureSpec[] }

export const testsDir = dirname(dirname(fileURLToPath(import.meta.url)))
export const repoDir = dirname(testsDir)
export const harnessDir = join(testsDir, 'harness')
export const cacheDir = join(testsDir, '.cache')

export const manifest: Manifest = JSON.parse(
  readFileSync(join(harnessDir, 'versions.json'), 'utf8'),
)

export function postgresImage(): string {
  const override = process.env.E2E_PG_IMAGE
  return override !== undefined && override !== '' ? override : manifest.postgresImage
}

export function selectedFixtures(ids: string[]): FixtureSpec[] {
  if (ids.length === 0) return manifest.fixtures
  return ids.map((id) => {
    const found = manifest.fixtures.find((f) => f.id === id)
    if (found === undefined) {
      throw new Error(
        `unknown fixture ${id}; known: ${manifest.fixtures.map((f) => f.id).join(', ')}`,
      )
    }
    return found
  })
}

/** The newest fixture inside the supported schema window; the auth project's UI reads it. */
export function pickAuthFixture<T extends { schemaVersion: number }>(fixtures: T[]): T {
  const inWindow = fixtures.filter((f) => schemaVersionSupported(f.schemaVersion))
  const picked = inWindow[inWindow.length - 1]
  if (picked === undefined) throw new Error('no fixture inside the supported schema window')
  return picked
}

export const roles = {
  app: 'dbos_app',
  readOnly: 'pharos_ro',
  write: 'pharos_rw',
  store: 'pharos_store',
} as const

export const apps = {
  python: { name: 'orders-py', version: 'orders-py-1' },
  typescript: { name: 'billing-ts', version: 'billing-ts-1' },
} as const

export const uiAdmin = { username: 'admin', password: 'harness-admin-password-1' }

export const uiEncryptionKey = Buffer.alloc(32, 21).toString('base64')

export const unsupportedExecutorVersion = 'unsupported-executor-version'

export type FixtureHandle = {
  id: string
  schemaVersion: number
  database: string
  frozenDatabase: string
  readOnlyUrl: string
  writeUrl: string
  frozenReadOnlyUrl: string
  frozenWriteUrl: string
  storeUrl: string
  uiUrl: string
  pythonSdk: string
  typescriptSdk: string
  pythonApp: { name: string; version: string }
  typescriptApp: { name: string; version: string }
}

export type StackHandle = {
  runId: string
  postgresImage: string
  network: string
  executors: boolean
  uiAdmin: { username: string; password: string }
  adminUrl: string
  noAuthUiUrl: string
  authFixtureId: string
  /** The newest fixture in the supported schema window, in the stack or not. */
  newestSupportedFixtureId: string
  supportedSchemaVersions: { min: number; max: number }
  fixtures: FixtureHandle[]
}

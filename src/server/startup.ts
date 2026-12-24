import { createOidcClient, type OidcClient } from './auth/oidc'
import { hashPassword } from './auth/password'
import { newToken } from './auth/sessions'
import { createSignInGuard, type SignInGuard } from './auth/signInGuard'
import { ensureFirstAdmin, FirstAdminError } from './auth/users'
import { type Config, ConfigError, loadConfig } from './config'
import type { Health } from './health'
import { defaultMigrationsDir, openStore, type Store, StoreError } from './store'

export type App = {
  config: Config
  store: Store
  absentUserHash: string
  signInGuard: SignInGuard
  oidc: OidcClient | undefined
}

export async function startOrExit(
  env: Record<string, string | undefined>,
  health: Health,
  log: (message: string) => void,
  exit: (code: number) => never,
  migrationsDir: string = defaultMigrationsDir,
): Promise<App> {
  try {
    const config = loadConfig(env)
    const store = await openStore(config.storeUrl, migrationsDir, log, config.migrateUrl)
    if (config.authMode === 'local') {
      try {
        await ensureFirstAdmin(store.pool, config.firstAdmin, log)
      } catch (error) {
        await store.close()
        throw error
      }
    }
    const absentUserHash = await hashPassword(`absent-user-${newToken()}`)
    health.markReady()
    const oidc =
      config.oidc === undefined ? undefined : createOidcClient(config.oidc, config.encryptionKey)
    return { config, store, absentUserHash, signInGuard: createSignInGuard({ log }), oidc }
  } catch (error) {
    if (
      error instanceof ConfigError ||
      error instanceof StoreError ||
      error instanceof FirstAdminError
    ) {
      log(`Pharos cannot start: ${error.message}`)
      return exit(1)
    }
    throw error
  }
}

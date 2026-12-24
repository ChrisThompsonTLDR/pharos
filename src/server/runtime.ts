import type { AuthDeps } from './auth/gate'
import type { ConnectionDeps } from './connections/endpoints'
import { createHealth, type Health } from './health'
import type { App } from './startup'
import type { DetailDeps } from './workflows/endpoints'

// Nitro bundles the startup plugin and the routes as separate chunks, each with its own copy of this module.
const healthKey = Symbol.for('dbos-ui.health')
const appKey = Symbol.for('dbos-ui.app')
const shared = globalThis as typeof globalThis & { [healthKey]?: Health; [appKey]?: App }

shared[healthKey] ??= createHealth()

export const health: Health = shared[healthKey]

export function setApp(app: App): void {
  shared[appKey] = app
}

export function getApp(): App {
  const app = shared[appKey]
  if (app === undefined) {
    throw new Error('the app has not started: configuration and store are not available yet')
  }
  return app
}

export function getConnectionDeps(): ConnectionDeps {
  const {
    encryptionKey,
    statementTimeoutSeconds,
    actionTimeoutSeconds,
    poolSize,
    pollListSeconds,
    pollOverviewSeconds,
    indexRecheckSeconds,
    sortCap,
    bulkCap,
    scanRows,
    facetWorkMemMb,
    sslRootCertDir,
  } = getApp().config
  return {
    ...getAuthDeps(),
    encryptionKey,
    statementTimeoutMs: statementTimeoutSeconds * 1000,
    actionTimeoutMs: actionTimeoutSeconds * 1000,
    poolSize,
    pollListSeconds,
    pollOverviewSeconds,
    indexRecheckSeconds,
    sortCap,
    bulkCap,
    scanRows,
    facetWorkMemMb,
    sslRootCertDir,
  }
}

export function getDetailDeps(): DetailDeps {
  return { ...getConnectionDeps(), pollDetailSeconds: getApp().config.pollDetailSeconds }
}

export function getAuthDeps(): AuthDeps {
  const { config, store, absentUserHash, signInGuard, oidc } = getApp()
  return {
    pool: store.pool,
    authMode: config.authMode,
    sessionIdleTimeoutHours: config.sessionIdleTimeoutHours,
    sessionMaxHours: config.sessionMaxHours,
    absentUserHash,
    signInGuard,
    oidc,
    allowedHosts: config.allowedHosts,
  }
}

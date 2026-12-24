import { describe, expect, it, vi } from 'vitest'

describe('runtime health', () => {
  it('is one process-wide instance even when the module is loaded twice', async () => {
    const first = (await import('./runtime')).health
    vi.resetModules()
    const second = (await import('./runtime')).health
    first.markReady()
    expect(second.check().status).toBe(200)
  })
})

describe('runtime app', () => {
  it('fails loudly when read before the app has started', async () => {
    const { getApp } = await import('./runtime')
    expect(() => getApp()).toThrow(/has not started/)
  })
})

describe('runtime connection deps', () => {
  it('carries the configured bulk cap to the actions', async () => {
    const { getConnectionDeps, setApp } = await import('./runtime')
    setApp({
      config: {
        encryptionKey: Buffer.alloc(32, 1),
        statementTimeoutSeconds: 10,
        actionTimeoutSeconds: 30,
        poolSize: 5,
        pollListSeconds: 5,
        pollOverviewSeconds: 30,
        indexRecheckSeconds: 300,
        sortCap: 10_000,
        scanRows: 250_000,
        facetWorkMemMb: 64,
        bulkCap: 7,
        authMode: 'insecure-no-auth',
        sessionIdleTimeoutHours: 8,
        sessionMaxHours: 168,
        allowedHosts: [],
      },
      store: { pool: {} },
      absentUserHash: '',
      oidc: undefined,
    } as unknown as Parameters<typeof setApp>[0])
    expect(getConnectionDeps().bulkCap).toBe(7)
  })
})

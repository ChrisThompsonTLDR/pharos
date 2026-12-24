import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from './config'
import { legacyEnvProblem } from './legacyEnv'

const base = {
  PHAROS_STORE_URL: 'postgres://pharos:secret@localhost:5432/pharos',
  PHAROS_AUTH_MODE: 'local',
  PHAROS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
}

describe('renamed environment variables', () => {
  it('refuses to start when an old variable is set, naming the new one and not the value', () => {
    const env = { ...base, DBOS_UI_STORE_URL: 'postgres://old-secret-value' }
    expect(() => loadConfig(env)).toThrow(ConfigError)
    expect(() => loadConfig(env)).toThrow(/DBOS_UI_STORE_URL is set.*use PHAROS_STORE_URL/)
    expect(() => loadConfig(env)).not.toThrow(/old-secret-value/)
  })

  it('refuses an old variable that has no new counterpart too', () => {
    expect(legacyEnvProblem({ DBOS_UI_ANYTHING: '1' })).toMatch(/use PHAROS_ANYTHING/)
  })

  it('starts when no old variable is set', () => {
    expect(legacyEnvProblem(base)).toBeUndefined()
    expect(loadConfig(base).authMode).toBe('local')
  })
})

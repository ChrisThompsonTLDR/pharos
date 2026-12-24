import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig, noAuthBind } from './config'

const storeUrl = 'postgres://dbos_ui:secret@localhost:5432/dbos_ui'
const encryptionKey = Buffer.alloc(32, 7).toString('base64')
const base = {
  PHAROS_STORE_URL: storeUrl,
  PHAROS_AUTH_MODE: 'local',
  PHAROS_ENCRYPTION_KEY: encryptionKey,
}

function secretFile(content: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dbos-ui-config-'))
  const file = join(dir, 'secret')
  writeFileSync(file, content)
  return file
}

describe('PHAROS_STORE_MIGRATE_URL', () => {
  const migrateUrl = 'postgres://dbos_ui_owner:other@localhost:5432/dbos_ui'

  it('is absent by default, which keeps the single-url setup', () => {
    expect(loadConfig(base).migrateUrl).toBeUndefined()
  })

  it('is read from the variable or from PHAROS_STORE_MIGRATE_URL_FILE', () => {
    expect(loadConfig({ ...base, PHAROS_STORE_MIGRATE_URL: migrateUrl }).migrateUrl).toBe(
      migrateUrl,
    )
    const file = secretFile(`${migrateUrl}\n`)
    expect(loadConfig({ ...base, PHAROS_STORE_MIGRATE_URL_FILE: file }).migrateUrl).toBe(migrateUrl)
  })

  it('must be a postgres url and cannot be set in both forms', () => {
    expect(() => loadConfig({ ...base, PHAROS_STORE_MIGRATE_URL: 'mysql://x' })).toThrow(
      /PHAROS_STORE_MIGRATE_URL must be a postgres/,
    )
    expect(() =>
      loadConfig({
        ...base,
        PHAROS_STORE_MIGRATE_URL: migrateUrl,
        PHAROS_STORE_MIGRATE_URL_FILE: secretFile(migrateUrl),
      }),
    ).toThrow(/both set/)
  })
})

describe('loadConfig', () => {
  it('reads the store url and auth mode and declares every default once', () => {
    expect(loadConfig(base)).toEqual({
      storeUrl,
      authMode: 'local',
      firstAdmin: undefined,
      encryptionKey: Buffer.alloc(32, 7),
      oidc: undefined,
      allowedHosts: [],
      statementTimeoutSeconds: 10,
      actionTimeoutSeconds: 30,
      poolSize: 5,
      pollListSeconds: 5,
      pollDetailSeconds: 2,
      pollOverviewSeconds: 30,
      indexRecheckSeconds: 300,
      sessionIdleTimeoutHours: 8,
      sessionMaxHours: 168,
      bulkCap: 10_000,
      sortCap: 10_000,
      scanRows: 50_000,
      facetWorkMemMb: 64,
    })
  })

  it('accepts the postgresql scheme', () => {
    const url = 'postgresql://localhost/dbos_ui'
    expect(loadConfig({ ...base, PHAROS_STORE_URL: url }).storeUrl).toBe(url)
  })

  it('reads the store url from the file named by PHAROS_STORE_URL_FILE and trims the trailing newline', () => {
    const file = secretFile(`${storeUrl}\n`)
    const config = loadConfig({
      ...base,
      PHAROS_STORE_URL: undefined,
      PHAROS_STORE_URL_FILE: file,
    })
    expect(config.storeUrl).toBe(storeUrl)
  })

  it('names the setting when it is missing', () => {
    expect(() => loadConfig({ ...base, PHAROS_STORE_URL: undefined })).toThrow(ConfigError)
    expect(() => loadConfig({ ...base, PHAROS_STORE_URL: undefined })).toThrow(
      /PHAROS_STORE_URL is required/,
    )
  })

  it('treats an empty value as missing', () => {
    expect(() => loadConfig({ ...base, PHAROS_STORE_URL: '' })).toThrow(
      /PHAROS_STORE_URL is required/,
    )
  })

  it('rejects a value and a file set together, naming both settings', () => {
    expect(() => loadConfig({ ...base, PHAROS_STORE_URL_FILE: '/run/secrets/x' })).toThrow(
      /PHAROS_STORE_URL and PHAROS_STORE_URL_FILE/,
    )
  })

  it('names the setting and the file when the secret file cannot be read', () => {
    expect(() =>
      loadConfig({
        ...base,
        PHAROS_STORE_URL: undefined,
        PHAROS_STORE_URL_FILE: '/nonexistent/store-url',
      }),
    ).toThrow(/PHAROS_STORE_URL_FILE.*\/nonexistent\/store-url/)
  })

  it('rejects an empty secret file', () => {
    expect(() =>
      loadConfig({
        ...base,
        PHAROS_STORE_URL: undefined,
        PHAROS_STORE_URL_FILE: secretFile('\n'),
      }),
    ).toThrow(/PHAROS_STORE_URL_FILE.*empty/)
  })

  it('rejects a value that is not a postgres url without echoing it', () => {
    const attempt = () => loadConfig({ ...base, PHAROS_STORE_URL: 'mysql://user:hunter2@host/db' })
    expect(attempt).toThrow(/PHAROS_STORE_URL must be a postgres:\/\/ or postgresql:\/\/ url/)
    expect(attempt).not.toThrow(/hunter2/)
  })
})

describe('auth mode', () => {
  it.each(['local', 'insecure-no-auth'])('accepts %s', (mode) => {
    expect(loadConfig({ ...base, PHAROS_AUTH_MODE: mode }).authMode).toBe(mode)
  })

  it('refuses to start without a mode and names the setting and the allowed values', () => {
    expect(() => loadConfig({ ...base, PHAROS_AUTH_MODE: undefined })).toThrow(
      /PHAROS_AUTH_MODE is required.*local, oidc, insecure-no-auth/,
    )
  })

  it('treats an empty mode as missing', () => {
    expect(() => loadConfig({ ...base, PHAROS_AUTH_MODE: '' })).toThrow(
      /PHAROS_AUTH_MODE is required/,
    )
  })

  it('refuses an unknown mode without echoing it', () => {
    const attempt = () => loadConfig({ ...base, PHAROS_AUTH_MODE: 'hunter2' })
    expect(attempt).toThrow(/PHAROS_AUTH_MODE is not a known mode.*local, oidc, insecure-no-auth/)
    expect(attempt).not.toThrow(/hunter2/)
  })
})

describe('numeric settings', () => {
  const settings = [
    ['PHAROS_STATEMENT_TIMEOUT_SECONDS', 'statementTimeoutSeconds', 10],
    ['PHAROS_ACTION_TIMEOUT_SECONDS', 'actionTimeoutSeconds', 30],
    ['PHAROS_POOL_SIZE', 'poolSize', 5],
    ['PHAROS_POLL_LIST_SECONDS', 'pollListSeconds', 5],
    ['PHAROS_POLL_DETAIL_SECONDS', 'pollDetailSeconds', 2],
    ['PHAROS_POLL_OVERVIEW_SECONDS', 'pollOverviewSeconds', 30],
    ['PHAROS_INDEX_RECHECK_SECONDS', 'indexRecheckSeconds', 300],
    ['PHAROS_SESSION_IDLE_TIMEOUT_HOURS', 'sessionIdleTimeoutHours', 8],
    ['PHAROS_SESSION_MAX_HOURS', 'sessionMaxHours', 168],
    ['PHAROS_BULK_CAP', 'bulkCap', 10_000],
    ['PHAROS_SORT_CAP', 'sortCap', 10_000],
    ['PHAROS_SCAN_ROWS', 'scanRows', 50_000],
    ['PHAROS_FACET_WORK_MEM_MB', 'facetWorkMemMb', 64],
  ] as const

  it.each(settings)('%s overrides its default', (name, key) => {
    expect(loadConfig({ ...base, [name]: '42' })[key]).toBe(42)
  })

  it.each(settings)('%s rejects a value that is not a positive integer, naming it', (name) => {
    for (const bad of ['0', '-3', '1.5', 'abc', '1e3', ' 7', '99999999999999999999']) {
      expect(() => loadConfig({ ...base, [name]: bad })).toThrow(
        new RegExp(`${name} must be a positive integer`),
      )
    }
  })

  it('refuses a scan bound above its upper bound and a facet memory outside 4 to 1,024 MB, naming them', () => {
    expect(loadConfig({ ...base, PHAROS_SCAN_ROWS: '1000000' }).scanRows).toBe(1_000_000)
    expect(() => loadConfig({ ...base, PHAROS_SCAN_ROWS: '1000001' })).toThrow(
      /PHAROS_SCAN_ROWS must be at most 1,000,000/,
    )
    expect(loadConfig({ ...base, PHAROS_FACET_WORK_MEM_MB: '4' }).facetWorkMemMb).toBe(4)
    expect(loadConfig({ ...base, PHAROS_FACET_WORK_MEM_MB: '1024' }).facetWorkMemMb).toBe(1_024)
    expect(() => loadConfig({ ...base, PHAROS_FACET_WORK_MEM_MB: '3' })).toThrow(
      /PHAROS_FACET_WORK_MEM_MB must be at least 4/,
    )
    expect(() => loadConfig({ ...base, PHAROS_FACET_WORK_MEM_MB: '1025' })).toThrow(
      /PHAROS_FACET_WORK_MEM_MB must be at most 1,024/,
    )
  })

  it('refuses a sort cap above its upper bound, naming it', () => {
    expect(loadConfig({ ...base, PHAROS_SORT_CAP: '100000' }).sortCap).toBe(100_000)
    expect(() => loadConfig({ ...base, PHAROS_SORT_CAP: '100001' })).toThrow(
      /PHAROS_SORT_CAP must be at most 100,000/,
    )
  })

  it.each([
    ['PHAROS_STATEMENT_TIMEOUT_SECONDS', 'statementTimeoutSeconds', 2_147_483],
    ['PHAROS_ACTION_TIMEOUT_SECONDS', 'actionTimeoutSeconds', 2_147_483],
    ['PHAROS_POLL_LIST_SECONDS', 'pollListSeconds', 2_147_483],
    ['PHAROS_POLL_DETAIL_SECONDS', 'pollDetailSeconds', 2_147_483],
    ['PHAROS_POLL_OVERVIEW_SECONDS', 'pollOverviewSeconds', 2_147_483],
    ['PHAROS_INDEX_RECHECK_SECONDS', 'indexRecheckSeconds', 2_147_483],
    ['PHAROS_SESSION_IDLE_TIMEOUT_HOURS', 'sessionIdleTimeoutHours', 87_600],
    ['PHAROS_SESSION_MAX_HOURS', 'sessionMaxHours', 87_600],
    ['PHAROS_BULK_CAP', 'bulkCap', 100_000],
  ] as const)('refuses %s past what its timer, interval or request can hold', (name, key, max) => {
    expect(loadConfig({ ...base, [name]: String(max) })[key]).toBe(max)
    expect(() => loadConfig({ ...base, [name]: String(max + 1) })).toThrow(
      new RegExp(`${name} must be at most ${max.toLocaleString('en-US')}`),
    )
  })

  it('refuses a first admin with only one of username and password', () => {
    expect(() => loadConfig({ ...base, PHAROS_ADMIN_USERNAME: 'root' })).toThrow(
      /must be set together/,
    )
    expect(() => loadConfig({ ...base, PHAROS_ADMIN_PASSWORD: 'pw' })).toThrow(
      /must be set together/,
    )
  })

  it('refuses a first admin password set both as a value and as a file', () => {
    expect(() =>
      loadConfig({
        ...base,
        PHAROS_ADMIN_USERNAME: 'root',
        PHAROS_ADMIN_PASSWORD: 'pw',
        PHAROS_ADMIN_PASSWORD_FILE: secretFile('pw'),
      }),
    ).toThrow(/PHAROS_ADMIN_PASSWORD and PHAROS_ADMIN_PASSWORD_FILE are both set/)
  })
})

describe('oidc settings', () => {
  const oidcBase = {
    ...base,
    PHAROS_AUTH_MODE: 'oidc',
    PHAROS_OIDC_ISSUER: 'https://idp.example.com/realms/ops',
    PHAROS_OIDC_CLIENT_ID: 'dbos-ui',
    PHAROS_OIDC_CLIENT_SECRET: 's3cret-value',
    PHAROS_OIDC_REDIRECT_URL: 'https://dbos.example.com/api/auth/oidc/callback',
  }

  it('reads the issuer, client id, client secret and redirect address', () => {
    expect(loadConfig(oidcBase).oidc).toEqual({
      issuer: 'https://idp.example.com/realms/ops',
      clientId: 'dbos-ui',
      clientSecret: 's3cret-value',
      redirectUrl: 'https://dbos.example.com/api/auth/oidc/callback',
      allowInsecureHttp: false,
      adminSubjects: [],
    })
  })

  it('reads the client secret from PHAROS_OIDC_CLIENT_SECRET_FILE', () => {
    const env: Record<string, string | undefined> = {
      ...oidcBase,
      PHAROS_OIDC_CLIENT_SECRET_FILE: secretFile('from-a-file\n'),
    }
    delete env.PHAROS_OIDC_CLIENT_SECRET
    expect(loadConfig(env).oidc?.clientSecret).toBe('from-a-file')
  })

  it('refuses both forms of the client secret', () => {
    expect(() =>
      loadConfig({ ...oidcBase, PHAROS_OIDC_CLIENT_SECRET_FILE: secretFile('x') }),
    ).toThrow(/PHAROS_OIDC_CLIENT_SECRET and PHAROS_OIDC_CLIENT_SECRET_FILE are both set/)
  })

  it.each([
    'PHAROS_OIDC_ISSUER',
    'PHAROS_OIDC_CLIENT_ID',
    'PHAROS_OIDC_CLIENT_SECRET',
    'PHAROS_OIDC_REDIRECT_URL',
  ])('refuses oidc mode without %s, naming it', (name) => {
    const env: Record<string, string | undefined> = { ...oidcBase }
    delete env[name]
    expect(() => loadConfig(env)).toThrow(new RegExp(`${name} is required`))
  })

  it('requires an https issuer unless plain http is allowed explicitly', () => {
    const http = { ...oidcBase, PHAROS_OIDC_ISSUER: 'http://idp.internal:5556/dex' }
    expect(() => loadConfig(http)).toThrow(/PHAROS_OIDC_ISSUER must be an https url/)
    const allowed = loadConfig({ ...http, PHAROS_OIDC_ALLOW_INSECURE_HTTP: 'true' })
    expect(allowed.oidc?.allowInsecureHttp).toBe(true)
  })

  it('refuses an allow-insecure value that is not true or false', () => {
    expect(() => loadConfig({ ...oidcBase, PHAROS_OIDC_ALLOW_INSECURE_HTTP: 'yes' })).toThrow(
      /PHAROS_OIDC_ALLOW_INSECURE_HTTP must be true or false/,
    )
  })

  it('requires the redirect address to be the callback route of this app', () => {
    expect(() =>
      loadConfig({ ...oidcBase, PHAROS_OIDC_REDIRECT_URL: 'https://dbos.example.com/callback' }),
    ).toThrow(/PHAROS_OIDC_REDIRECT_URL must end with \/api\/auth\/oidc\/callback/)
    expect(() => loadConfig({ ...oidcBase, PHAROS_OIDC_REDIRECT_URL: 'not a url' })).toThrow(
      /PHAROS_OIDC_REDIRECT_URL must be an absolute http or https url/,
    )
  })

  it('never echoes the client secret in an error', () => {
    const attempt = () => loadConfig({ ...oidcBase, PHAROS_OIDC_ISSUER: 'nope' })
    expect(attempt).toThrow(ConfigError)
    expect(attempt).not.toThrow(/s3cret-value/)
  })

  it('reads the subjects that become admins on first sign-in, trimmed, exact and unique', () => {
    const config = loadConfig({
      ...oidcBase,
      PHAROS_OIDC_ADMIN_SUBJECTS: ' sub-1, Sub-2 ,,sub-1 ',
    })
    expect(config.oidc?.adminSubjects).toEqual(['sub-1', 'Sub-2'])
  })

  it('ignores the oidc settings in the other modes', () => {
    expect(loadConfig({ ...oidcBase, PHAROS_AUTH_MODE: 'local' }).oidc).toBeUndefined()
  })
})

describe('the encryption key for stored connection strings', () => {
  it('is required and named when missing', () => {
    expect(() => loadConfig({ ...base, PHAROS_ENCRYPTION_KEY: undefined })).toThrow(
      /PHAROS_ENCRYPTION_KEY is required/,
    )
  })

  it('is read from PHAROS_ENCRYPTION_KEY_FILE', () => {
    const config = loadConfig({
      ...base,
      PHAROS_ENCRYPTION_KEY: undefined,
      PHAROS_ENCRYPTION_KEY_FILE: secretFile(`${encryptionKey}\n`),
    })
    expect(config.encryptionKey).toEqual(Buffer.alloc(32, 7))
  })

  it('rejects both forms set together', () => {
    expect(() =>
      loadConfig({ ...base, PHAROS_ENCRYPTION_KEY_FILE: secretFile(encryptionKey) }),
    ).toThrow(/PHAROS_ENCRYPTION_KEY and PHAROS_ENCRYPTION_KEY_FILE are both set/)
  })

  it('rejects a key of the wrong length without echoing it', () => {
    const attempt = () => loadConfig({ ...base, PHAROS_ENCRYPTION_KEY: 'c2hvcnQ=' })
    expect(attempt).toThrow(/PHAROS_ENCRYPTION_KEY must be base64 text of exactly 32 bytes/)
    expect(attempt).not.toThrow(/c2hvcnQ/)
  })
})

describe('PHAROS_ALLOWED_HOSTS', () => {
  it('reads host names and addresses, with or without a port, in lower case', () => {
    expect(
      loadConfig({
        ...base,
        PHAROS_ALLOWED_HOSTS: ' UI.Example.com , 10.0.0.5:8080,[fd00::1]:3000',
      }).allowedHosts,
    ).toEqual(['ui.example.com', '10.0.0.5:8080', '[fd00::1]:3000'])
  })

  it.each(['*', 'http://ui.example.com', 'ui.example.com/path', 'a,,b', 'ui:99999', 'ui:'])(
    'refuses %j, naming the setting',
    (value) => {
      expect(() => loadConfig({ ...base, PHAROS_ALLOWED_HOSTS: value })).toThrow(
        /PHAROS_ALLOWED_HOSTS must be a comma-separated list/,
      )
    },
  )
})

describe('PHAROS_SSL_ROOT_CERT_DIR', () => {
  it('is unset by default', () => {
    expect(loadConfig(base).sslRootCertDir).toBeUndefined()
  })

  it('reads an absolute directory', () => {
    expect(
      loadConfig({ ...base, PHAROS_SSL_ROOT_CERT_DIR: '/etc/dbos-ui/certs' }).sslRootCertDir,
    ).toBe('/etc/dbos-ui/certs')
  })

  it('refuses a relative path, naming the setting', () => {
    expect(() => loadConfig({ ...base, PHAROS_SSL_ROOT_CERT_DIR: 'certs' })).toThrow(
      /PHAROS_SSL_ROOT_CERT_DIR must be an absolute path/,
    )
  })
})

describe('the listen address in insecure-no-auth', () => {
  const noAuth = { PHAROS_AUTH_MODE: 'insecure-no-auth' }

  it('leaves every other mode alone', () => {
    expect(noAuthBind({ PHAROS_AUTH_MODE: 'local', HOST: '0.0.0.0' })).toEqual({ kind: 'keep' })
    expect(noAuthBind({ PHAROS_AUTH_MODE: 'oidc' })).toEqual({ kind: 'keep' })
  })

  it('listens on 127.0.0.1 when no address is set', () => {
    expect(noAuthBind(noAuth)).toEqual({ kind: 'loopback', host: '127.0.0.1' })
    expect(noAuthBind({ ...noAuth, HOST: '' })).toEqual({ kind: 'loopback', host: '127.0.0.1' })
  })

  it.each(['127.0.0.1', '::1', 'localhost', '127.0.0.2'])(
    'keeps the loopback address %s',
    (host) => {
      expect(noAuthBind({ ...noAuth, HOST: host })).toEqual({ kind: 'keep' })
      expect(noAuthBind({ ...noAuth, NITRO_HOST: host, HOST: '0.0.0.0' })).toEqual({ kind: 'keep' })
    },
  )

  it.each(['0.0.0.0', '::', '192.168.1.20', 'dbos-ui.internal'])(
    'refuses to listen on %s, naming the way out',
    (host) => {
      const decision = noAuthBind({ ...noAuth, HOST: host })
      expect(decision).toEqual({ kind: 'refuse', message: expect.stringContaining(host) })
      expect(decision).toEqual({
        kind: 'refuse',
        message: expect.stringContaining('PHAROS_NO_AUTH_LISTEN_ALL=true'),
      })
      expect(noAuthBind({ ...noAuth, NITRO_HOST: host, HOST: '127.0.0.1' }).kind).toBe('refuse')
    },
  )

  it('listens anywhere only when told to in so many words', () => {
    expect(noAuthBind({ ...noAuth, HOST: '0.0.0.0', PHAROS_NO_AUTH_LISTEN_ALL: 'true' })).toEqual({
      kind: 'keep',
    })
    expect(noAuthBind({ ...noAuth, PHAROS_NO_AUTH_LISTEN_ALL: 'false' }).kind).toBe('loopback')
    expect(noAuthBind({ ...noAuth, PHAROS_NO_AUTH_LISTEN_ALL: 'yes' })).toEqual({
      kind: 'refuse',
      message: 'PHAROS_NO_AUTH_LISTEN_ALL must be true or false',
    })
  })
})

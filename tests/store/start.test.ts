import { mkdtempSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDatabase, query, shippedMigrationNames, type TestDatabase } from './postgres'
import { otherEncryptionKey, runUntilExit, runUntilHealthy, startServer } from './server'

const password = 'hunter2-never-print-me'
const firstAdmin = {
  PHAROS_ADMIN_USERNAME: 'admin',
  PHAROS_ADMIN_PASSWORD: 'first-admin-password-1',
}
const unreachableUrl = `postgres://dbos_ui:${password}@127.0.0.1:1/dbos_ui`
const databases: TestDatabase[] = []

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.drop()))
})

async function freshDatabase() {
  const database = await createDatabase()
  databases.push(database)
  return database
}

function secretFile(content: string) {
  const file = join(mkdtempSync(join(tmpdir(), 'dbos-ui-secret-')), 'secret')
  writeFileSync(file, content)
  return file
}

describe('the built server refuses to start', () => {
  it('without any settings, naming the store url', async () => {
    const { status, output } = await runUntilExit({})
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_STORE_URL is required/)
  })

  it('without an auth mode, naming the setting and the allowed values', async () => {
    const { status, output } = await runUntilExit({ PHAROS_STORE_URL: unreachableUrl })
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_AUTH_MODE is required.*local, oidc, insecure-no-auth/)
    expect(output).not.toContain(password)
  })

  it('with an unknown auth mode', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: unreachableUrl,
      PHAROS_AUTH_MODE: 'magic-code',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_AUTH_MODE is not a known mode/)
    expect(output).not.toContain(password)
  })

  it('without the connection encryption key, naming the setting, before it touches the store', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: unreachableUrl,
      PHAROS_AUTH_MODE: 'local',
      PHAROS_ENCRYPTION_KEY: '',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_ENCRYPTION_KEY is required/)
    expect(output).not.toMatch(/unreachable/)
    expect(output).not.toContain(password)
  })

  it('with an encryption key of the wrong size, without printing it', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: unreachableUrl,
      PHAROS_AUTH_MODE: 'local',
      PHAROS_ENCRYPTION_KEY: 'dG9vLXNob3J0LWtleS1oZXJl',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_ENCRYPTION_KEY must be base64 text of exactly 32 bytes/)
    expect(output).not.toContain('dG9vLXNob3J0LWtleS1oZXJl')
  })

  it('with oidc and no provider settings, naming the first missing one', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: unreachableUrl,
      PHAROS_AUTH_MODE: 'oidc',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_OIDC_ISSUER is required when PHAROS_AUTH_MODE is oidc/)
  })

  it('when a secret is set both as a value and as a file, naming the setting and printing neither', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: unreachableUrl,
      PHAROS_STORE_URL_FILE: secretFile(unreachableUrl),
      PHAROS_AUTH_MODE: 'local',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_STORE_URL and PHAROS_STORE_URL_FILE are both set/)
    expect(output).not.toContain(password)
  })

  it('when the secret file cannot be read, naming the setting and the file', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL_FILE: '/nonexistent/store-url',
      PHAROS_AUTH_MODE: 'local',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_STORE_URL_FILE points to \/nonexistent\/store-url/)
  })

  it('with a numeric setting that is not a positive integer, naming it', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: unreachableUrl,
      PHAROS_AUTH_MODE: 'local',
      PHAROS_POOL_SIZE: '0',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_POOL_SIZE must be a positive integer/)
  })

  it('when the store is unreachable, without printing its password', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: unreachableUrl,
      PHAROS_AUTH_MODE: 'local',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/PHAROS_STORE_URL is unreachable/)
    expect(output).not.toContain(password)
  })

  it('when the store was migrated by a newer version, leaving it untouched', async () => {
    const database = await freshDatabase()
    const first = await runUntilHealthy({
      PHAROS_STORE_URL: database.url,
      PHAROS_AUTH_MODE: 'local',
      ...firstAdmin,
    })
    expect(first.output).not.toMatch(/cannot start/)
    await query(
      database.url,
      "INSERT INTO dbos_ui_migrations (name, run_on) VALUES ('9999999999999_from_the_future', now())",
    )
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: database.url,
      PHAROS_AUTH_MODE: 'local',
      ...firstAdmin,
    })
    expect(status).toBe(1)
    expect(output).toMatch(/newer version.*9999999999999_from_the_future/)
    const recorded = await query<{ name: string }>(
      database.url,
      'SELECT name FROM dbos_ui_migrations ORDER BY name',
    )
    expect(recorded.map((row) => row.name)).toEqual(
      [...shippedMigrationNames(), '9999999999999_from_the_future'].sort(),
    )
  })
})

describe('the built server starts', () => {
  it('migrates an empty store and answers the health route when configured with values', async () => {
    const database = await freshDatabase()
    await runUntilHealthy({
      PHAROS_STORE_URL: database.url,
      PHAROS_AUTH_MODE: 'insecure-no-auth',
    })
    const rows = await query<{ key: string }>(database.url, 'SELECT key FROM store_meta')
    expect(rows).toEqual([{ key: 'store_created' }])
  })

  it('reads the store url and the encryption key from files and does not print them', async () => {
    const database = await freshDatabase()
    const { output } = await runUntilHealthy({
      PHAROS_STORE_URL_FILE: secretFile(`${database.url}\n`),
      PHAROS_ENCRYPTION_KEY: '',
      PHAROS_ENCRYPTION_KEY_FILE: secretFile(`${otherEncryptionKey}\n`),
      PHAROS_AUTH_MODE: 'local',
      ...firstAdmin,
    })
    expect(output).not.toContain(new URL(database.url).password)
    expect(output).not.toContain(otherEncryptionKey)
    const rows = await query<{ key: string }>(database.url, 'SELECT key FROM store_meta')
    expect(rows).toHaveLength(1)
  })

  it('starts twice against the same store without re-running migrations', async () => {
    const database = await freshDatabase()
    const settings = {
      PHAROS_STORE_URL: database.url,
      PHAROS_AUTH_MODE: 'local',
      ...firstAdmin,
    }
    await runUntilHealthy(settings)
    await runUntilHealthy(settings)
    const recorded = await query<{ name: string }>(
      database.url,
      'SELECT name FROM dbos_ui_migrations ORDER BY name',
    )
    expect(recorded.map((row) => row.name)).toEqual(shippedMigrationNames())
  })
})

function nonLoopbackAddress(): string {
  const found = Object.values(networkInterfaces())
    .flat()
    .find((address) => address !== undefined && address.family === 'IPv4' && !address.internal)
  if (found === undefined) {
    throw new Error(
      'this machine has no non-loopback IPv4 address to probe the listen address with',
    )
  }
  return found.address
}

function connects(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

describe('insecure-no-auth listens on loopback only', () => {
  it('listens on 127.0.0.1 when no address is set, and not on another interface', async () => {
    const database = await freshDatabase()
    const server = await startServer({
      PHAROS_STORE_URL: database.url,
      PHAROS_AUTH_MODE: 'insecure-no-auth',
      HOST: '',
    })
    try {
      const port = Number(new URL(server.baseUrl).port)
      expect(server.output()).toContain('insecure-no-auth: listening on 127.0.0.1 only')
      expect(await connects('127.0.0.1', port)).toBe(true)
      expect(await connects(nonLoopbackAddress(), port)).toBe(false)
    } finally {
      await server.stop()
    }
  })

  it('refuses to start on an address other machines can reach, naming the way out', async () => {
    const { status, output } = await runUntilExit({
      PHAROS_STORE_URL: unreachableUrl,
      PHAROS_AUTH_MODE: 'insecure-no-auth',
      HOST: '0.0.0.0',
    })
    expect(status).toBe(1)
    expect(output).toMatch(/would listen on 0\.0\.0\.0, which other machines can reach/)
    expect(output).toContain('PHAROS_NO_AUTH_LISTEN_ALL=true')
  })

  it('listens everywhere when told to, and still answers only loopback host names', async () => {
    const database = await freshDatabase()
    const server = await startServer({
      PHAROS_STORE_URL: database.url,
      PHAROS_AUTH_MODE: 'insecure-no-auth',
      HOST: '0.0.0.0',
      PHAROS_NO_AUTH_LISTEN_ALL: 'true',
    })
    try {
      const port = Number(new URL(server.baseUrl).port)
      const address = nonLoopbackAddress()
      expect(await connects(address, port)).toBe(true)
      const refused = await fetch(`http://${address}:${port}/api/workflows`)
      expect(refused.status).toBe(403)
      expect(((await refused.json()) as { error: string }).error).toBe('host_not_allowed')
    } finally {
      await server.stop()
    }
  })
})

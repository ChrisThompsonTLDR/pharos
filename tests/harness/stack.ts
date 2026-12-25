import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { supportedSchemaVersions } from '../../src/server/dbos/window.ts'
import {
  apps,
  cacheDir,
  type FixtureHandle,
  type FixtureSpec,
  manifest,
  pickAuthFixture,
  postgresImage,
  roles,
  type StackHandle,
  uiAdmin,
} from './config.ts'
import { docker, dockerResult, dockerWorkTimeoutMs, log, sleep } from './docker.ts'
import { dumpPath, pythonImage, typescriptImage } from './fixtures.ts'
import { fixtureBuildRun, runIdFromEnv, runImageFilters } from './images.ts'
import { psql, randomSecret, startPostgres } from './postgres.ts'
import { createRolesSql, grantsSql } from './roles.ts'
import { noAuthUiEnv, uiEnv } from './ui-env.ts'

export { runIdFromEnv }

const names = (runId: string) => ({
  network: `pharos-e2e-${runId}`,
  postgres: `pharos-e2e-${runId}-pg`,
  label: `pharos-e2e.run=${runId}`,
})

export function stackFile(runId: string): string {
  return join(cacheDir, `stack-${runId}.json`)
}

export function readStack(runId: string): StackHandle {
  return JSON.parse(readFileSync(stackFile(runId), 'utf8'))
}

function executorsEnabled(): boolean {
  const mode = process.env.FIXTURE_EXECUTORS ?? 'run'
  if (mode !== 'run' && mode !== 'none') {
    throw new Error(`FIXTURE_EXECUTORS must be "run" or "none", got "${mode}"`)
  }
  return mode === 'run'
}

function uiPublishPort(): number | null {
  const value = process.env.E2E_UI_PORT
  if (value === undefined || value === '') return null
  const port = Number(value)
  if (!/^[1-9][0-9]*$/.test(value) || port > 65535) {
    throw new Error(`E2E_UI_PORT must be a port number from 1 to 65535, got "${value}"`)
  }
  return port
}

function containerEnvFile(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`])
}

async function waitHealthy(container: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const probe =
    "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))"
  for (;;) {
    if (dockerResult(['exec', container, 'node', '-e', probe]).code === 0) return
    if (Date.now() > deadline) {
      throw new Error(
        `${container} did not answer /health within ${timeoutMs / 1000} seconds:\n${dockerResult(['logs', '--tail', '40', container]).stderr}`,
      )
    }
    await sleep(1000)
  }
}

async function waitExecutorServing(container: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const logs = dockerResult(['logs', container])
    if (`${logs.stdout}${logs.stderr}`.includes('serving ')) return
    const state = docker(['inspect', '--format', '{{.State.Status}}', container]).trim()
    if (state !== 'running') {
      throw new Error(`${container} stopped: ${logs.stderr.split('\n').slice(-20).join('\n')}`)
    }
    if (Date.now() > deadline)
      throw new Error(`${container} did not start serving in ${timeoutMs / 1000} seconds`)
    await sleep(1000)
  }
}

export async function up(specs: FixtureSpec[], uiImage: string): Promise<StackHandle> {
  const runId = runIdFromEnv()
  const n = names(runId)
  const executors = executorsEnabled()
  const publishPort = uiPublishPort()
  const password = {
    superuser: randomSecret(),
    app: randomSecret(),
    readOnly: randomSecret(),
    write: randomSecret(),
    store: randomSecret(),
  }
  docker(['network', 'create', '--label', n.label, n.network])
  await startPostgres({
    name: n.postgres,
    network: n.network,
    image: postgresImage(),
    runLabel: n.label,
    superuserPassword: password.superuser,
  })
  psql(
    n.postgres,
    'postgres',
    `CREATE ROLE ${roles.app} LOGIN PASSWORD '${password.app}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
  )
  psql(n.postgres, 'postgres', createRolesSql(password))

  const fixtures: FixtureHandle[] = []
  for (const spec of specs) {
    const database = `dbos_${spec.id}`
    const store = `pharos_${spec.id}`
    psql(n.postgres, 'postgres', `CREATE DATABASE "${database}" OWNER ${roles.app}`)
    psql(n.postgres, 'postgres', `CREATE DATABASE "${store}" OWNER ${roles.store}`)
    docker(
      [
        'exec',
        '-i',
        n.postgres,
        'pg_restore',
        '-U',
        'postgres',
        '-d',
        database,
        '--no-owner',
        `--role=${roles.app}`,
        '--exit-on-error',
      ],
      readFileSync(dumpPath(spec.id)),
      dockerWorkTimeoutMs,
    )
    psql(n.postgres, database, 'ANALYZE')
    const tables = psql(
      n.postgres,
      database,
      `select table_name from information_schema.tables where table_schema = 'dbos'`,
    )
      .split('\n')
      .filter(Boolean)
    psql(n.postgres, database, grantsSql(spec.schemaVersion, tables))
    const frozen = `${database}_frozen`
    psql(
      n.postgres,
      'postgres',
      `CREATE DATABASE "${frozen}" TEMPLATE "${database}" OWNER ${roles.app}`,
    )
    const url = (user: string, secret: string, db: string) =>
      `postgresql://${user}:${secret}@pg:5432/${db}`
    fixtures.push({
      id: spec.id,
      schemaVersion: spec.schemaVersion,
      database,
      frozenDatabase: frozen,
      readOnlyUrl: url(roles.readOnly, password.readOnly, database),
      writeUrl: url(roles.write, password.write, database),
      frozenReadOnlyUrl: url(roles.readOnly, password.readOnly, frozen),
      frozenWriteUrl: url(roles.write, password.write, frozen),
      storeUrl: url(roles.store, password.store, store),
      uiUrl: `http://ui-${spec.id}.localhost:3000`,
      pythonSdk: spec.python.sdk,
      typescriptSdk: spec.typescript.sdk,
      pythonApp: apps.python,
      typescriptApp: apps.typescript,
    })
    log(`restored ${spec.id} and applied the role grants`)
  }

  if (executors) {
    const started: string[] = []
    for (const spec of specs) {
      const appUrl = `postgresql://${roles.app}:${password.app}@pg:5432/dbos_${spec.id}`
      for (const [kind, image, app] of [
        ['py', pythonImage(spec), apps.python],
        ['ts', typescriptImage(spec), apps.typescript],
      ] as const) {
        const name = `${n.postgres.replace(/-pg$/, '')}-${kind}-${spec.id}`
        docker([
          'run',
          '-d',
          '--name',
          name,
          '--network',
          n.network,
          '--label',
          n.label,
          '--memory',
          '512m',
          '--memory-swap',
          '512m',
          ...containerEnvFile({
            DBOS_SYSTEM_DATABASE_URL: appUrl,
            FIXTURE_APP_NAME: app.name,
            FIXTURE_APP_VERSION: app.version,
          }),
          image,
          'serve',
        ])
        started.push(name)
      }
    }
    for (const name of started) await waitExecutorServing(name, 120_000)
    log(`executors running: ${started.length}`)
  } else {
    log('FIXTURE_EXECUTORS=none: no executor is running, enqueued workflows stay enqueued')
  }

  const authFixture = pickAuthFixture(fixtures)
  const uiNames: string[] = []
  for (const f of fixtures) {
    const containers: [string, string, Record<string, string>][] = [['ui', `ui-${f.id}`, uiEnv(f)]]
    if (f === authFixture) containers.push(['ui-noauth', 'ui-noauth', noAuthUiEnv(f)])
    for (const [suffix, alias, env] of containers) {
      const name = `${n.postgres.replace(/-pg$/, '')}-${suffix}-${f.id}`
      const publish =
        publishPort !== null && f === authFixture && suffix === 'ui'
          ? ['-p', `127.0.0.1:${publishPort}:3000`]
          : []
      docker([
        'run',
        '-d',
        '--name',
        name,
        '--network',
        n.network,
        '--network-alias',
        alias,
        '--label',
        n.label,
        '--memory',
        '512m',
        '--memory-swap',
        '512m',
        ...publish,
        ...containerEnvFile(env),
        uiImage,
      ])
      uiNames.push(name)
    }
  }
  for (const name of uiNames) await waitHealthy(name, 90_000)
  log(`UI containers healthy: ${uiNames.length}`)

  const handle: StackHandle = {
    runId,
    postgresImage: postgresImage(),
    network: n.network,
    executors,
    uiAdmin,
    adminUrl: `postgresql://postgres:${password.superuser}@pg:5432/postgres`,
    noAuthUiUrl: 'http://ui-noauth.localhost:3000',
    authFixtureId: authFixture.id,
    newestSupportedFixtureId: pickAuthFixture(manifest.fixtures).id,
    supportedSchemaVersions,
    fixtures,
  }
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(stackFile(runId), JSON.stringify(handle), { mode: 0o600 })
  chmodSync(stackFile(runId), 0o600)
  return handle
}

export function runnerName(runId: string): string {
  return `pharos-e2e-${runId}-runner`
}

export function down(runId: string): void {
  const n = names(runId)
  const labels = [n.label, names(fixtureBuildRun(runId)).label]
  for (const label of labels) {
    const ids = docker(['ps', '-aq', '--filter', `label=${label}`])
      .split('\n')
      .filter(Boolean)
    if (ids.length > 0) docker(['rm', '-f', '-v', ...ids])
  }
  docker(['rm', '-f', '-v', runnerName(runId)])
  const images = runImageFilters(runId).flatMap((reference) =>
    docker(['image', 'ls', '-q', '--filter', `reference=${reference}`])
      .split('\n')
      .filter(Boolean),
  )
  if (images.length > 0) docker(['rmi', ...new Set(images)])
  rmSync(stackFile(runId), { force: true })
  for (const label of labels) {
    const networks = docker([
      'network',
      'ls',
      '--format',
      '{{.Name}}',
      '--filter',
      `label=${label}`,
    ])
      .split('\n')
      .filter(Boolean)
    if (networks.length > 0) docker(['network', 'rm', ...networks])
  }
  log(`removed the containers, network and images of run ${runId}`)
}

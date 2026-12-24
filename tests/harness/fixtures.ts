import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apps, cacheDir, type FixtureSpec, harnessDir, postgresImage } from './config.ts'
import {
  docker,
  dockerAsync,
  dockerBuildTimeoutMs,
  dockerBytes,
  dockerWorkTimeoutMs,
  log,
} from './docker.ts'
import { fixtureBuildRun, fixtureImageTag, runIdFromEnv } from './images.ts'
import { createAppRoleAndDatabase, psql, randomSecret, startPostgres } from './postgres.ts'

const fixturesDir = join(harnessDir, 'fixtures')

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

function sourceHash(): string {
  const hash = createHash('sha256')
  for (const file of [
    ...walk(fixturesDir),
    join(harnessDir, 'versions.json'),
    join(harnessDir, 'fixtures.ts'),
  ].sort()) {
    hash.update(file)
    hash.update(readFileSync(file))
  }
  hash.update(postgresImage())
  return hash.digest('hex').slice(0, 12)
}

export function fixtureCacheDir(): string {
  return join(cacheDir, 'fixtures', sourceHash())
}

export function dumpPath(id: string): string {
  return join(fixtureCacheDir(), `${id}.dump`)
}

export function pythonImage(spec: FixtureSpec): string {
  return fixtureImageTag('py', spec.python.sdk, sourceHash(), runIdFromEnv())
}

export function typescriptImage(spec: FixtureSpec): string {
  return fixtureImageTag('ts', spec.typescript.sdk, sourceHash(), runIdFromEnv())
}

export async function buildImages(specs: FixtureSpec[]): Promise<void> {
  const jobs = specs.flatMap((spec) => [
    { tag: pythonImage(spec), dir: 'python', sdk: spec.python.sdk },
    { tag: typescriptImage(spec), dir: 'ts', sdk: spec.typescript.sdk },
  ])
  const results = await Promise.all(
    jobs.map(async (job) => {
      const r = await dockerAsync(
        [
          'build',
          '-q',
          '--build-arg',
          `DBOS_VERSION=${job.sdk}`,
          '-t',
          job.tag,
          join(fixturesDir, job.dir),
        ],
        dockerBuildTimeoutMs,
      )
      return { job, r }
    }),
  )
  for (const { job, r } of results) {
    if (r.code !== 0) throw new Error(`building ${job.tag} failed: ${r.stderr.trim()}`)
    log(`built ${job.tag}`)
  }
}

type Seeder = { image: string; app: { name: string; version: string } }

async function runStage(
  network: string,
  seeder: Seeder,
  url: string,
  mode: string,
  allowedExitCodes: number[],
  label: string,
  fixtureId: string,
): Promise<void> {
  const name = `${label}-${fixtureId}-${seeder.app.name}-${mode}`
  const r = await dockerAsync(
    [
      'run',
      '--rm',
      '--name',
      name,
      '--network',
      network,
      '--label',
      `dbos-ui-e2e.run=${label}`,
      '--memory',
      '768m',
      '--memory-swap',
      '768m',
      '-e',
      `DBOS_SYSTEM_DATABASE_URL=${url}`,
      '-e',
      `FIXTURE_APP_NAME=${seeder.app.name}`,
      '-e',
      `FIXTURE_APP_VERSION=${seeder.app.version}`,
      seeder.image,
      mode,
    ],
    dockerWorkTimeoutMs,
  )
  if (!allowedExitCodes.includes(r.code)) {
    throw new Error(
      `${seeder.app.name} stage ${mode} exited ${r.code}, expected ${allowedExitCodes.join(' or ')}:\n${r.stderr.split('\n').slice(-25).join('\n')}`,
    )
  }
}

async function seedApp(
  network: string,
  seeder: Seeder,
  url: string,
  label: string,
  fixtureId: string,
): Promise<void> {
  await runStage(network, seeder, url, 'seed-crash-start', [17], label, fixtureId)
  await runStage(network, seeder, url, 'seed-crash-recover', [17], label, fixtureId)
  await runStage(network, seeder, url, 'seed-crash-recover', [0], label, fixtureId)
  await runStage(network, seeder, url, 'seed', [0], label, fixtureId)
}

const suspendSql = `
UPDATE dbos.workflow_status
SET status = 'SUSPENDED', suspend_key = 'never-sent', delay_until_epoch_ms = created_at + 86400000
WHERE workflow_uuid = (
  SELECT workflow_uuid FROM dbos.workflow_status
  WHERE name = 'waits_for_message' AND application_name = '${apps.python.name}' AND status = 'PENDING'
  ORDER BY created_at DESC LIMIT 1
);
`

export async function seedFixtures(specs: FixtureSpec[], force: boolean): Promise<void> {
  const todo = specs.filter((s) => force || !existsSync(dumpPath(s.id)))
  if (todo.length === 0) {
    log(`fixtures are cached in ${fixtureCacheDir()}`)
    return
  }
  await buildImages(todo)
  const run = fixtureBuildRun(runIdFromEnv())
  const network = `dbos-ui-${run}`
  const container = `${run}-pg`
  const appPassword = randomSecret()
  docker(['network', 'create', '--label', `dbos-ui-e2e.run=${run}`, network])
  try {
    await startPostgres({
      name: container,
      network,
      image: postgresImage(),
      runLabel: `dbos-ui-e2e.run=${run}`,
      superuserPassword: randomSecret(),
    })
    mkdirSync(fixtureCacheDir(), { recursive: true })
    await Promise.all(
      todo.map(async (spec) => {
        const database = `dbos_${spec.id}`
        createAppRoleAndDatabase(container, appPassword, database)
        const url = `postgresql://dbos_app:${appPassword}@pg:5432/${database}`
        await seedApp(network, { image: pythonImage(spec), app: apps.python }, url, run, spec.id)
        await seedApp(
          network,
          { image: typescriptImage(spec), app: apps.typescript },
          url,
          run,
          spec.id,
        )
        const version = Number(
          psql(container, database, 'select version from dbos.dbos_migrations').trim(),
        )
        if (version !== spec.schemaVersion) {
          throw new Error(
            `${spec.id}: expected schema version ${spec.schemaVersion}, the SDKs produced ${version}`,
          )
        }
        if (spec.schemaVersion >= 132) psql(container, database, suspendSql)
        writeFileSync(
          dumpPath(spec.id),
          dockerBytes(
            [
              'exec',
              container,
              'pg_dump',
              '-U',
              'postgres',
              '-Fc',
              '--no-owner',
              '--no-privileges',
              database,
            ],
            dockerWorkTimeoutMs,
          ),
        )
        log(`seeded ${spec.id} at schema version ${version}`)
      }),
    )
  } finally {
    const ids = docker(['ps', '-aq', '--filter', `label=dbos-ui-e2e.run=${run}`])
      .split('\n')
      .filter(Boolean)
    if (ids.length > 0) docker(['rm', '-f', '-v', ...ids])
    docker(['network', 'rm', network])
  }
}

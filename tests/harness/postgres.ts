import { randomBytes } from 'node:crypto'
import { docker, dockerResult, log, sleep } from './docker.ts'

export function randomSecret(): string {
  return randomBytes(18).toString('hex')
}

export function psql(container: string, database: string, sql: string): string {
  return docker(
    [
      'exec',
      '-i',
      container,
      'psql',
      '-U',
      'postgres',
      '-d',
      database,
      '-X',
      '-q',
      '-t',
      '-A',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    sql,
  )
}

const tmpfsSize = '2g'

export function dataDirectoryTmpfs(image: string): string {
  const match = /^postgres:(\d+)[.@-]/.exec(image)
  if (match === null) throw new Error(`cannot read the Postgres major from image ${image}`)
  const dataDirectory = Number(match[1]) >= 18 ? '/var/lib/postgresql' : '/var/lib/postgresql/data'
  return `${dataDirectory}:rw,size=${tmpfsSize}`
}

export async function startPostgres(options: {
  name: string
  network: string
  image: string
  runLabel: string
  superuserPassword: string
}): Promise<void> {
  docker([
    'run',
    '-d',
    '--name',
    options.name,
    '--network',
    options.network,
    '--network-alias',
    'pg',
    '--label',
    options.runLabel,
    '--memory',
    '3g',
    '--memory-swap',
    '3g',
    '--shm-size',
    '256m',
    '--tmpfs',
    dataDirectoryTmpfs(options.image),
    '-e',
    `POSTGRES_PASSWORD=${options.superuserPassword}`,
    options.image,
    'postgres',
    '-c',
    'max_connections=300',
    '-c',
    'fsync=off',
    '-c',
    'synchronous_commit=off',
    '-c',
    'full_page_writes=off',
    '-c',
    'wal_level=minimal',
    '-c',
    'max_wal_senders=0',
    '-c',
    'max_wal_size=128MB',
    '-c',
    'min_wal_size=32MB',
  ])
  const deadline = Date.now() + 90_000
  for (;;) {
    const r = dockerResult([
      'exec',
      options.name,
      'pg_isready',
      '-U',
      'postgres',
      '-h',
      '127.0.0.1',
    ])
    if (r.code === 0) {
      const probe = dockerResult([
        'exec',
        options.name,
        'psql',
        '-U',
        'postgres',
        '-X',
        '-t',
        '-A',
        '-c',
        'select 1',
      ])
      if (probe.code === 0) return
    }
    if (Date.now() > deadline) {
      throw new Error(`postgres ${options.name} did not become ready in 90 seconds`)
    }
    await sleep(500)
  }
}

export function createAppRoleAndDatabase(
  container: string,
  appPassword: string,
  database: string,
): void {
  const exists = psql(
    container,
    'postgres',
    `select 1 from pg_roles where rolname = 'dbos_app'`,
  ).trim()
  if (exists !== '1') {
    psql(
      container,
      'postgres',
      `CREATE ROLE dbos_app LOGIN PASSWORD '${appPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
    )
  }
  psql(container, 'postgres', `CREATE DATABASE "${database}" OWNER dbos_app`)
  log(`created database ${database}`)
}

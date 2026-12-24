import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import { promisify } from 'node:util'
import pg from 'pg'

const run = promisify(execFile)

function readTrimmed(path: string): string {
  return readFileSync(path, 'utf8').trim()
}

function rotationalFlags(): string {
  const devices = readdirSync('/sys/block').filter(
    (device) => !device.startsWith('loop') && !device.startsWith('ram'),
  )
  if (devices.length === 0) {
    return 'no block device is visible inside the job container'
  }
  return devices
    .map((device) => {
      const rotational = readTrimmed(`/sys/block/${device}/queue/rotational`)
      return `${device}=${rotational === '1' ? 'spinning disk' : 'non-rotational (SSD or NVMe)'}`
    })
    .join(', ')
}

export async function hardwareRecord(dataDirectory: string): Promise<Record<string, string>> {
  const df = await run('df', ['-T', '-BM', dataDirectory])
  const dfLine = df.stdout.trim().split('\n').at(-1)
  if (dfLine === undefined) {
    throw new Error(`df printed nothing for ${dataDirectory}`)
  }
  const memInfo = readTrimmed('/proc/meminfo')
    .split('\n')
    .find((line) => line.startsWith('MemTotal:'))
  if (memInfo === undefined) {
    throw new Error('/proc/meminfo has no MemTotal line')
  }
  return {
    'CPUs visible to the job': String(os.availableParallelism()),
    'cgroup cpu.max (quota period, microseconds)': readTrimmed('/sys/fs/cgroup/cpu.max'),
    'cgroup memory.max (bytes)': readTrimmed('/sys/fs/cgroup/memory.max'),
    'cgroup memory.swap.max (bytes)': existsSync('/sys/fs/cgroup/memory.swap.max')
      ? readTrimmed('/sys/fs/cgroup/memory.swap.max')
      : 'file not present (swap is not accounted for this cgroup)',
    'host MemTotal': memInfo.replace(/\s+/g, ' '),
    kernel: `${os.type()} ${os.release()}`,
    'data directory filesystem (df -T)': dfLine.replace(/\s+/g, ' '),
    'block device rotation': rotationalFlags(),
  }
}

const interesting = [
  'shared_buffers',
  'effective_cache_size',
  'work_mem',
  'maintenance_work_mem',
  'max_parallel_workers_per_gather',
  'max_parallel_workers',
  'max_parallel_maintenance_workers',
  'random_page_cost',
  'jit',
  'dynamic_shared_memory_type',
  'max_wal_size',
  'checkpoint_timeout',
  'max_connections',
  'lc_collate',
  'default_toast_compression',
  'server_version',
]

export async function postgresRecord(
  adminDatabaseUrl: string,
): Promise<{ version: string; settings: Record<string, string> }> {
  const client = new pg.Client({ connectionString: adminDatabaseUrl })
  await client.connect()
  try {
    const version = await client.query<{ version: string }>('SELECT version() AS version')
    const rows = await client.query<{ name: string; setting: string; unit: string | null }>(
      'SELECT name, setting, unit FROM pg_settings WHERE name = ANY($1) ORDER BY name',
      [interesting],
    )
    const settings: Record<string, string> = {}
    for (const row of rows.rows) {
      settings[row.name] = row.unit === null ? row.setting : `${row.setting} ${row.unit}`
    }
    const text = version.rows[0]?.version
    if (text === undefined) {
      throw new Error('the database did not answer select version()')
    }
    return { version: text, settings }
  } finally {
    await client.end()
  }
}

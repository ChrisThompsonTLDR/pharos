import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')

const durableOnPurpose: Record<string, string> = {
  'compose.example.yaml':
    'the documented example operators copy keeps its durability and its volume',
  'compose.proxy.example.yaml':
    'the documented example operators copy keeps its durability and its volume',
  'scripts/verify-quick-start.sh':
    'it runs the documented compose example, which must keep its durable settings',
  '.gitea/workflows/acceptance.yml':
    'the acceptance run proves the app against a real, durable server',
}

const workflowFolders = ['.gitea', '.github'].filter((folder) => existsSync(join(root, folder)))

const required = ['fsync=off', 'synchronous_commit=off', 'full_page_writes=off']

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.cache') return []
    const path = join(dir, entry.name)
    return entry.isDirectory() ? walk(path) : [path]
  })
}

function scanned(): string[] {
  return [
    ...walk(join(root, 'scripts')),
    ...walk(join(root, 'tests')),
    ...workflowFolders.flatMap((folder) => walk(join(root, folder))),
  ]
    .filter((file) => /\.(sh|ts|mjs|yml|yaml)$/.test(file) && !file.endsWith('.test.ts'))
    .map((file) => relative(root, file))
}

describe('every throwaway CI Postgres runs without durability and in memory', () => {
  const starters = scanned().filter((file) => {
    const text = readFileSync(join(root, file), 'utf8')
    return /POSTGRES_PASSWORD|^\s*services:\s*$/m.test(text) && /postgres/i.test(text)
  })

  it('finds the places that start a Postgres', () => {
    expect(starters).toEqual(
      expect.arrayContaining([
        'scripts/run-store-tests.sh',
        'scripts/run-shell-browser-tests.sh',
        'scripts/verify-image.sh',
        'tests/harness/postgres.ts',
      ]),
    )
  })

  it('starts nothing from a workflow services block, where no tmpfs or setting can be passed', () => {
    for (const file of scanned().filter((f) => /^\.(gitea|github)\/workflows\//.test(f))) {
      if (file in durableOnPurpose) continue
      expect(readFileSync(join(root, file), 'utf8'), file).not.toMatch(/^\s*services:\s*$/m)
    }
  })

  for (const file of starters.filter((f) => !(f in durableOnPurpose))) {
    it(`${file} passes the three settings and mounts the data directory as tmpfs`, () => {
      const text = readFileSync(join(root, file), 'utf8')
      expect(text).toMatch(/--tmpfs|'--tmpfs'/)
      if (file.endsWith('.sh')) {
        expect(text).toContain('ci-postgres.sh')
        expect(text).toContain('CI_PG_SETTINGS')
        expect(text).toContain('ci_pg_tmpfs')
      } else {
        for (const setting of required) expect(text).toContain(setting)
      }
    })
  }

  it('keeps the three settings in the shared script', () => {
    const text = readFileSync(join(root, 'scripts', 'ci-postgres.sh'), 'utf8')
    for (const setting of required) expect(text).toContain(`-c ${setting}`)
  })

  it('names a reason for every allowlisted file and keeps it durable', () => {
    for (const [file, reason] of Object.entries(durableOnPurpose)) {
      expect(reason.length).toBeGreaterThan(10)
      let text: string
      try {
        text = readFileSync(join(root, file), 'utf8')
      } catch {
        continue
      }
      expect(text, file).not.toMatch(/tmpfs|fsync=off|ci-postgres\.sh/)
    }
  })

  it('mounts the data directory where each image keeps it', () => {
    const mount = (image: string) =>
      execFileSync(
        'bash',
        [
          '-c',
          'source "$1"; ci_pg_tmpfs "$2" 64m',
          'bash',
          join(root, 'scripts', 'ci-postgres.sh'),
          image,
        ],
        { encoding: 'utf8' },
      ).trim()
    expect(mount('postgres:14.25-alpine@sha256:aa')).toBe('/var/lib/postgresql/data:rw,size=64m')
    expect(mount('postgres:15.20-alpine@sha256:aa')).toBe('/var/lib/postgresql/data:rw,size=64m')
    expect(mount('postgres:17-alpine@sha256:aa')).toBe('/var/lib/postgresql/data:rw,size=64m')
    expect(mount('postgres:18.7-alpine@sha256:aa')).toBe('/var/lib/postgresql:rw,size=64m')
    expect(mount('postgres:19.0@sha256:aa')).toBe('/var/lib/postgresql:rw,size=64m')
    expect(() => mount('redis:7')).toThrow()
  })
})

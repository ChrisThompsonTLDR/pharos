import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const harnessDir = join(import.meta.dirname, '..', 'tests', 'harness')
const fixturesDir = join(harnessDir, 'fixtures')

type Fixture = { id: string; python: { sdk: string }; typescript: { sdk: string } }
const { fixtures }: { fixtures: Fixture[] } = JSON.parse(
  readFileSync(join(harnessDir, 'versions.json'), 'utf8'),
)

describe('the Python fixture images', () => {
  it('install from a hashed lock, so a rebuild gives the same dependency set', () => {
    const dockerfile = readFileSync(join(fixturesDir, 'python', 'Dockerfile'), 'utf8')
    expect(dockerfile).toContain('--require-hashes')
    expect(dockerfile).not.toMatch(/pip install[^\n]*dbos==/)
  })

  it.each(fixtures)('has a lock for $python.sdk that pins every package with hashes', (fixture) => {
    const path = join(fixturesDir, 'python', 'locks', `${fixture.python.sdk}.txt`)
    expect(existsSync(path)).toBe(true)
    const lock = readFileSync(path, 'utf8')
    expect(lock).toContain(`dbos==${fixture.python.sdk} \\`)
    const requirements = lock.split('\n').filter((line) => /^[A-Za-z0-9_.-]+==/.test(line))
    expect(requirements.length).toBeGreaterThan(1)
    for (const requirement of requirements) {
      expect(requirement).toMatch(/==[^;\s]+(\s*;[^\\]*)?\s\\$/)
    }
    expect(lock.match(/--hash=sha256:/g)?.length).toBeGreaterThanOrEqual(requirements.length)
  })
})

describe('the TypeScript fixture images', () => {
  it('install with npm ci from a lockfile', () => {
    const dockerfile = readFileSync(join(fixturesDir, 'ts', 'Dockerfile'), 'utf8')
    expect(dockerfile).toContain('npm ci')
    expect(dockerfile).not.toContain('npm install')
  })

  it.each(fixtures)('has a lockfile for $typescript.sdk', (fixture) => {
    const dir = join(fixturesDir, 'ts', 'locks', fixture.typescript.sdk)
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    expect(manifest.dependencies).toEqual({ '@dbos-inc/dbos-sdk': fixture.typescript.sdk })
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'))
    expect(lock.lockfileVersion).toBeGreaterThanOrEqual(3)
    expect(lock.packages['node_modules/@dbos-inc/dbos-sdk'].version).toBe(fixture.typescript.sdk)
    for (const [name, entry] of Object.entries<{ integrity?: string; link?: boolean }>(
      lock.packages,
    )) {
      if (name !== '') {
        expect(entry.integrity ?? 'missing', name).toMatch(/^sha(256|512)-/)
      }
    }
  })
})

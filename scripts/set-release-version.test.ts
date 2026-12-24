import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertVersion, setVersion, versionOfTag } from './set-release-version.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'release-version-'))
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({ name: 'x', version: '0.0.0' }, null, 2)}\n`,
  )
  writeFileSync(
    join(dir, 'package-lock.json'),
    `${JSON.stringify({ name: 'x', version: '0.0.0', packages: { '': { name: 'x', version: '0.0.0' }, 'node_modules/a': { version: '1.2.3' } } }, null, 2)}\n`,
  )
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const read = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8'))

describe('the version a release tag stands for', () => {
  it('is the tag without its v', () => {
    expect(versionOfTag('v0.2.1')).toBe('0.2.1')
    expect(versionOfTag('v10.20.30')).toBe('10.20.30')
  })

  it.each(['0.2.1', 'v0.2', 'v0.2.1-rc.1', 'v01.2.3', 'latest', ''])('refuses %j', (tag) => {
    expect(() => versionOfTag(tag)).toThrow(/vX\.Y\.Z/)
  })
})

describe('setting the version of a release build', () => {
  it('writes it to package.json and to the root entries of package-lock.json only', () => {
    expect(setVersion(dir, 'v1.4.0')).toBe('1.4.0')
    expect(read('package.json').version).toBe('1.4.0')
    expect(read('package-lock.json').version).toBe('1.4.0')
    expect(read('package-lock.json').packages[''].version).toBe('1.4.0')
    expect(read('package-lock.json').packages['node_modules/a'].version).toBe('1.2.3')
  })

  it('fails, and writes nothing, for a tag that is not vX.Y.Z', () => {
    expect(() => setVersion(dir, 'main')).toThrow()
    expect(read('package.json').version).toBe('0.0.0')
  })
})

describe('checking that a build carries its tag', () => {
  it('passes when package.json holds the tag version', () => {
    setVersion(dir, 'v1.4.0')
    expect(() => assertVersion(dir, 'v1.4.0')).not.toThrow()
  })

  it('fails and names both versions when it does not', () => {
    expect(() => assertVersion(dir, 'v1.4.0')).toThrow(/package\.json says 0\.0\.0.*v1\.4\.0/)
  })

  it('fails when the lock file disagrees with package.json', () => {
    setVersion(dir, 'v1.4.0')
    writeFileSync(
      join(dir, 'package-lock.json'),
      `${JSON.stringify({ version: '0.0.0', packages: { '': { version: '1.4.0' } } })}\n`,
    )
    expect(() => assertVersion(dir, 'v1.4.0')).toThrow(/package-lock\.json/)
  })
})

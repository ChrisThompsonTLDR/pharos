import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { thirdPartyNotices } from './third-party-notices.ts'

const root = join(import.meta.dirname, '..')

function project(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'notices-'))
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return dir
}

const lockOf = (packages: Record<string, object>) => ({ packages: { '': {}, ...packages } })

describe('the third-party notices', () => {
  it('hold the license text of every production dependency of this repository', () => {
    const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const notices = thirdPartyNotices(root)
    for (const [key, spec] of Object.entries<string>(dependencies)) {
      const [, name = key, version = spec] = /^npm:(.+)@(.+)$/.exec(spec) ?? []
      expect(notices).toContain(`\n${name} ${version} (`)
    }
    expect(notices).toMatch(/\ntailwindcss \d/)
    expect(notices).not.toMatch(/\nvitest \d/)
    expect(notices).toContain('Permission is hereby granted, free of charge')
  })

  it('take the license from the README when the package has no license file', () => {
    const dir = project({
      'package-lock.json': lockOf({ 'node_modules/a': {} }),
      'node_modules/a/package.json': { name: 'a', version: '1.0.0', license: 'MIT', author: 'Ann' },
      'node_modules/a/README.md': '# a\n\n## License\n\nThe text\n',
    })
    expect(thirdPartyNotices(dir)).toMatch(/states the license MIT\. Author: Ann\.[\s\S]*The text/)
  })

  it('fail on a package that states no license and on one that is not installed', () => {
    const unlicensed = project({
      'package-lock.json': lockOf({ 'node_modules/a': {} }),
      'node_modules/a/package.json': { name: 'a', version: '1.0.0' },
    })
    expect(() => thirdPartyNotices(unlicensed)).toThrow('neither a license file nor')
    const missing = project({ 'package-lock.json': lockOf({ 'node_modules/b': {} }) })
    expect(() => thirdPartyNotices(missing)).toThrow('node_modules/b is in package-lock.json but')
  })

  it('are written into the image, beside the built files it copies', () => {
    const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8')
    expect(dockerfile).toContain('scripts/third-party-notices.ts .output/THIRD-PARTY-NOTICES.txt')
    expect(dockerfile).toContain('COPY --from=build /app/.output ./.output')
    expect(readFileSync(join(root, 'docs/operations.md'), 'utf8')).toContain(
      '`/app/.output/THIRD-PARTY-NOTICES.txt`',
    )
  })
})

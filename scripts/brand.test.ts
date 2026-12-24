import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')

// What a person reads must say Pharos. Each pattern below is a place where the old name
// stays on purpose: a running install stores the cookie names, and the test containers keep theirs.
const allowed = [
  /__Host-dbos-ui-/g,
  /Symbol\.for\('dbos-ui\./g,
  /'dbos-ui[ a-z0-9]*'/g,
  /dbos-ui(?::|-docs-|-store\.dump)/g,
  /`dbos-ui`/g,
  /dbos-ui-pickle-marker/g,
  /Upgrading from dbos-ui/g,
]

const scanned = [
  'src',
  'README.md',
  'docs',
  'scripts/build-docs.ts',
  'scripts/docs-site',
  ':!docs/spec14',
  ':!docs/internal',
  ':!docs/research',
  ':!src/**/*.test.ts',
  ':!src/routeTree.gen.ts',
]

function trackedFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', ...scanned], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((file) => file !== '' && !/\.(png|svg)$/.test(file))
}

describe('the product name', () => {
  it('is Pharos in every user-facing source', () => {
    const offenders: string[] = []
    for (const file of trackedFiles()) {
      const text = allowed.reduce(
        (rest, pattern) => rest.replace(pattern, ''),
        readFileSync(join(root, file), 'utf8'),
      )
      const hit = text.match(/dbos[ -]ui/i)
      if (hit) offenders.push(`${file}: ${hit[0]}`)
    }
    expect(offenders).toEqual([])
  })

  it('puts the mark and the name in the header, the title and the README', () => {
    const header = readFileSync(join(root, 'src/components/shell/Header.tsx'), 'utf8')
    const rootRoute = readFileSync(join(root, 'src/routes/__root.tsx'), 'utf8')
    const readme = readFileSync(join(root, 'README.md'), 'utf8')
    expect(header).toContain('<span>Pharos</span>')
    expect(rootRoute).toContain("{ title: 'Pharos' }")
    expect(rootRoute).toContain('/apple-touch-icon.png')
    expect(readme).toMatch(/^# Pharos$/m)
    expect(readme).toContain('public/pharos-mark-dark.svg')
    expect(readme).toContain('not made or endorsed by DBOS, Inc.')
  })
})

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')

describe('the product name', () => {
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

import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findTailwindPlusPackages } from './check-no-tailwind-plus.ts'

const script = join(import.meta.dirname, 'check-no-tailwind-plus.ts')

function project(manifest: object, lock: object) {
  const dir = mkdtempSync(join(tmpdir(), 'dbos-ui-twplus-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock))
  return dir
}

describe('findTailwindPlusPackages', () => {
  it('finds Tailwind Plus packages in every dependency section', () => {
    const found = findTailwindPlusPackages(
      {
        dependencies: { '@tailwindplus/elements': '1.0.0' },
        devDependencies: { tailwindplus: '1.0.0' },
        optionalDependencies: { '@tailwindui/react': '1.0.0' },
        peerDependencies: { '@tailwindplus/catalyst': '1.0.0' },
      },
      { packages: {} },
    )
    expect(found.sort()).toEqual([
      '@tailwindplus/catalyst',
      '@tailwindplus/elements',
      '@tailwindui/react',
      'tailwindplus',
    ])
  })

  it('finds a Tailwind Plus package that only a transitive dependency pulls in', () => {
    const found = findTailwindPlusPackages(
      { dependencies: { harmless: '1.0.0' } },
      { packages: { '': {}, 'node_modules/harmless/node_modules/@tailwindplus/elements': {} } },
    )
    expect(found).toEqual(['@tailwindplus/elements'])
  })

  it('does not flag plain Tailwind CSS packages or lookalike names', () => {
    const found = findTailwindPlusPackages(
      {
        dependencies: { tailwindcss: '4.3.5', 'tailwind-merge': '3.0.0' },
        devDependencies: { '@tailwindcss/vite': '4.3.5', 'my-tailwindplus-notes': '1.0.0' },
      },
      { packages: { 'node_modules/tailwindcss': {}, 'node_modules/@tailwindcss/vite': {} } },
    )
    expect(found).toEqual([])
  })
})

describe('check-no-tailwind-plus command', () => {
  it('exits 0 for a clean project', () => {
    const dir = project({ dependencies: { tailwindcss: '4.3.5' } }, { packages: {} })
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
    expect(result.status).toBe(0)
  })

  it('exits non-zero and names the package when a Tailwind Plus package is present', () => {
    const dir = project({ dependencies: { '@tailwindplus/elements': '1.0.0' } }, { packages: {} })
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/@tailwindplus\/elements/)
  })

  it('exits non-zero when package-lock.json is missing instead of checking only the manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dbos-ui-twplus-'))
    writeFileSync(join(dir, 'package.json'), '{}')
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/package-lock\.json/)
  })
})

import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const biome = join(root, 'node_modules', '.bin', 'biome')

function lint(filePath: string, source: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dbos-ui-biome-'))
  copyFileSync(join(root, 'biome.json'), join(dir, 'biome.json'))
  mkdirSync(dirname(join(dir, filePath)), { recursive: true })
  writeFileSync(join(dir, filePath), source)
  return spawnSync(biome, ['lint', '--vcs-enabled=false', '.'], { cwd: dir, encoding: 'utf8' })
}

const frameworkImports = [
  "import { createFileRoute } from '@tanstack/react-router'",
  "import { createServerFn } from '@tanstack/react-start'",
  "import { defineHandler } from 'nitro/h3'",
  "import { defineNitroPlugin } from 'nitro/runtime'",
  "import { useState } from 'react'",
  "import { renderToString } from 'react-dom/server'",
  "import type { Plugin } from 'vite'",
  "import { getRequest } from '@tanstack/react-start/server'",
]

describe('server modules stay framework free', () => {
  it.each(frameworkImports)('rejects %s in src/server', (statement) => {
    const result = lint('src/server/example.ts', `${statement}\nexport const x = 1\n`)
    expect(result.status).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).toMatch(/noRestrictedImports/)
  })

  it('rejects a dynamic import of the framework in src/server', () => {
    const result = lint(
      'src/server/example.ts',
      "export const load = () => import('@tanstack/react-start')\n",
    )
    expect(result.status).not.toBe(0)
  })

  it('allows node builtins and relative imports in src/server', () => {
    const result = lint(
      'src/server/example.ts',
      "import { readFileSync } from 'node:fs'\nimport { x } from './other'\nexport const y = [readFileSync, x]\n",
    )
    expect(result.status).toBe(0)
  })

  it('allows the framework outside src/server', () => {
    const result = lint(
      'src/routes/example.tsx',
      "import { createFileRoute } from '@tanstack/react-router'\nexport const r = createFileRoute\n",
    )
    expect(result.status).toBe(0)
  })
})

describe('server modules cannot reach the framework by relative path', () => {
  it.each([
    ['src/server/example.ts', "import { x } from '../routes/health'"],
    ['src/server/example.ts', "import { x } from '../nitro/boot'"],
    ['src/server/example.ts', "import { x } from '../routes'"],
    ['src/server/example.ts', "import { x } from '../../src/routes/health'"],
    ['src/server/deep/example.ts', "import { x } from '../../routes/health'"],
    ['src/server/deep/example.ts', "import { x } from '../../nitro/boot'"],
    ['src/server/deep/nested/example.ts', "import { x } from '../../../nitro/boot'"],
  ])('rejects %s importing %s', (filePath, statement) => {
    const result = lint(filePath, `${statement}\nexport const y = x\n`)
    expect(result.status).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).toMatch(/noRestrictedImports/)
  })

  it('rejects a dynamic import of a routes module by relative path', () => {
    const result = lint(
      'src/server/example.ts',
      "export const load = () => import('../routes/health')\n",
    )
    expect(result.status).not.toBe(0)
  })

  it('still allows a relative import of a sibling server module', () => {
    const result = lint(
      'src/server/deep/example.ts',
      "import { x } from '../config'\nimport { y } from './store'\nexport const z = [x, y]\n",
    )
    expect(result.status).toBe(0)
  })
})

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

type Entry = { version?: string; dev?: boolean }
const lock: { packages: Record<string, Entry> } = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'package-lock.json'), 'utf8'),
)

// First releases without the advisories: glob GHSA-3g3m-2fjr-6pw4, minimatch GHSA-g3hv-75wg-m249.
const fixedFrom = { glob: [14, 0, 6], minimatch: [11, 0, 9] } as const

function atLeast(version: string, floor: readonly number[]): boolean {
  const parts = version.split('.').map(Number)
  for (let index = 0; index < floor.length; index += 1) {
    const have = parts[index] ?? 0
    const need = floor[index] ?? 0
    if (have !== need) {
      return have > need
    }
  }
  return true
}

describe('the production dependencies in package-lock.json', () => {
  for (const [name, floor] of Object.entries(fixedFrom)) {
    it(`resolve ${name} to ${floor.join('.')} or newer`, () => {
      const installed = Object.entries(lock.packages).filter(
        ([path, entry]) => path.endsWith(`node_modules/${name}`) && entry.dev !== true,
      )
      expect(installed.length).toBeGreaterThan(0)
      for (const [path, entry] of installed) {
        expect(atLeast(entry.version ?? '0', floor), `${path} ${entry.version}`).toBe(true)
      }
    })
  }
})

import { expect } from 'vitest'
import type { FilterField } from '../../src/server/dbos/filters'
import type { ReadSettings } from '../../src/server/dbos/read'
import * as readModule from '../../src/server/dbos/read'
import type { Fixture } from './read-contract-data'
import type { ReadFeature } from './read-contract-features'

export type ReadModule = typeof readModule

export type Ctx = {
  read: ReadModule
  url: string
  writeUrl: string
  adminUrl: string
  version: number
  f: Fixture
  settings: ReadSettings
}

export type Check = {
  key: string
  name: string
  covers: readonly ReadFeature[]
  heavy?: boolean
  mutates?: boolean
  run: (ctx: Ctx) => Promise<void>
}

type FacetInput = Omit<Parameters<Ctx['read']['readFacets']>[1], 'fields' | 'expanded'> & {
  expanded: boolean
}

export async function facetOf(ctx: Ctx, field: FilterField, input: FacetInput) {
  const { expanded, ...rest } = input
  const facets = await ctx.read.readFacets(
    ctx.url,
    { ...rest, fields: [field], expanded: expanded ? [field] : [] },
    ctx.settings,
  )
  return facets[field]
}

export type CheckResult = { key: string; error: unknown }

const notReads = ['rateBucketWidthMs']

export function exportedReads(): string[] {
  return Object.entries(readModule)
    .filter(([name, value]) => typeof value === 'function' && !notReads.includes(name))
    .map(([name]) => name)
    .sort()
}

export function recordReads(): { read: ReadModule; calls: Set<string> } {
  const calls = new Set<string>()
  const read = new Proxy(readModule, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if (typeof value !== 'function' || typeof key !== 'string') {
        return value
      }
      return (...args: unknown[]) => {
        calls.add(key)
        return (value as (...a: unknown[]) => unknown)(...args)
      }
    },
  }) as ReadModule
  return { read, calls }
}

export function assertEveryReadCalled(calls: ReadonlySet<string>, version: number): void {
  const missing = exportedReads().filter((name) => !calls.has(name))
  if (missing.length > 0) {
    throw new Error(
      `src/server/dbos/read.ts exports ${missing.join(', ')}, which no check in tests/store/read-contract-checks.ts called at schema ${version}. Add a check that calls it (and list the feature it proves in tests/store/read-contract-features.ts); see "Adding a schema version to the window", step 4, and "The read module" in README.md.`,
    )
  }
}

export function same<T>(actual: T, expected: T): void {
  expect(actual).toEqual(expected)
}

export async function runChecks(ctx: Ctx, checks: readonly Check[]): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  for (const check of checks) {
    try {
      await check.run(ctx)
      results.push({ key: check.key, error: null })
    } catch (error) {
      results.push({ key: check.key, error })
    }
  }
  return results
}

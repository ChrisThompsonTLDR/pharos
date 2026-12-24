import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { schemaVersionSupported } from '../src/server/dbos/window'
import { pgIndependent, specSetFilter, specSetFromEnv } from '../tests/e2e/spec-set'

const root = join(import.meta.dirname, '..')
const read = (...parts: string[]) => readFileSync(join(root, ...parts), 'utf8')

type Entry = { independent?: { title: string; reason: string }[]; unmarked?: string }
const classes: { specs: Record<string, Entry> } = JSON.parse(
  read('tests', 'harness', 'spec-classes.json'),
)
const specFiles = readdirSync(join(root, 'tests', 'e2e'))
  .filter((name) => name.endsWith('.spec.ts'))
  .sort()

const tagged =
  /\btest(?:\.describe)?\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,\s*\{\s*tag:\s*pgIndependent,?\s*\}/g

function taggedTitles(file: string): string[] {
  const source = read('tests', 'e2e', file)
  const titles = [...source.matchAll(tagged)].map((m) => m[2] as string)
  const uses = source.match(/\bpgIndependent\b/g)?.length ?? 0
  const imports = source.match(/import \{ pgIndependent \} from '\.\/spec-set\.ts'/g)?.length ?? 0
  expect(
    uses - imports,
    `${file} uses pgIndependent somewhere other than as the { tag: pgIndependent } argument of test or test.describe with a literal title`,
  ).toBe(titles.length)
  return titles
}

describe('the marking of the Postgres-independent UI specs', () => {
  it('classifies every spec file, and only files that exist', () => {
    expect(Object.keys(classes.specs).sort()).toEqual(specFiles)
  })

  it('gives every classification a reason, so a new spec forces a decision', () => {
    for (const [file, entry] of Object.entries(classes.specs)) {
      expect(entry.independent !== undefined || entry.unmarked !== undefined, file).toBe(true)
      if (entry.unmarked !== undefined) {
        expect(entry.unmarked.trim().length, `${file}: unmarked needs a reason`).toBeGreaterThan(20)
      }
      for (const item of entry.independent ?? []) {
        expect(item.reason.trim().length, `${file}: ${item.title} needs a reason`).toBeGreaterThan(
          20,
        )
      }
    }
  })

  it('tags exactly the tests the classification lists as independent, in both directions', () => {
    for (const file of specFiles) {
      const listed = (classes.specs[file]?.independent ?? []).map((item) => item.title).sort()
      expect(taggedTitles(file).sort(), file).toEqual(listed)
    }
  })

  it('lists nothing as independent in the specs that read the server version, the roles or the store', () => {
    for (const file of specFiles) {
      if (!/\.(harness|auth)\.spec\.ts$/.test(file)) continue
      expect(classes.specs[file]?.independent, file).toBeUndefined()
    }
  })
})

describe('the spec sets the harness runs', () => {
  const title = (tag: boolean) => `a test${tag ? ` ${pgIndependent}` : ''}`

  it('selects a tagged test only in the independent set and every other test only in the database set', () => {
    const independent = specSetFilter('independent')
    const database = specSetFilter('database')
    expect(independent.grep?.test(title(true))).toBe(true)
    expect(independent.grep?.test(title(false))).toBe(false)
    expect(independent.grepInvert).toBeUndefined()
    expect(database.grepInvert?.test(title(true))).toBe(true)
    expect(database.grepInvert?.test(title(false))).toBe(false)
    expect(database.grep).toBeUndefined()
    expect(specSetFilter('all')).toEqual({})
  })

  it('reads the set from E2E_SPEC_SET, runs both sets by default and refuses an unknown name', () => {
    expect(specSetFromEnv({})).toBe('all')
    expect(specSetFromEnv({ E2E_SPEC_SET: '' })).toBe('all')
    expect(specSetFromEnv({ E2E_SPEC_SET: 'database' })).toBe('database')
    expect(specSetFromEnv({ E2E_SPEC_SET: 'independent' })).toBe('independent')
    expect(() => specSetFromEnv({ E2E_SPEC_SET: 'both' })).toThrow('E2E_SPEC_SET=both')
  })

  it('applies the filter in the Playwright config and passes the set into the runner container', () => {
    expect(read('tests', 'playwright.config.ts')).toContain(
      '...specSetFilter(specSetFromEnv(process.env)),',
    )
    expect(read('tests', 'harness', 'cli.ts')).toContain(
      '{ E2E_SPEC_SET: specSetFromEnv(process.env) }',
    )
  })
})

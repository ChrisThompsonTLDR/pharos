import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { scanActionsDirectory, scanDirectory, scanImporters } from '../../scripts/dbos-sql-guard'
import { supportedSchemaVersions } from '../../src/server/dbos/window'
import { declaredSchemaVersions, sdkMigrationsThrough, windowVersions } from '../store/dbos-schema'
import { readChecks, smoke } from '../store/read-contract-checks'
import { exportedReads } from '../store/read-contract-context'
import { featureMarkers, readFeatures } from '../store/read-contract-features'
import {
  exportedActions,
  unexercisedClientExports,
  writeActions,
} from '../store/write-contract-actions'

const root = join(import.meta.dirname, '..', '..')

// These checks need no database, so they run in the unit suite, which runs on every pull request.

describe('the declared schema window', () => {
  it('is the declared list of versions, in order, with no gaps', () => {
    const versions = [...declaredSchemaVersions]
    expect(versions).toEqual(windowVersions())
    expect(supportedSchemaVersions).toEqual({
      min: versions[0],
      max: versions.at(-1),
    })
    expect(versions.every((v, i) => i === 0 || v === (versions[i - 1] as number) + 1)).toBe(true)
  })

  it('has a non-empty SDK migration at every declared version, so each can be built', () => {
    for (const version of declaredSchemaVersions) {
      const all = sdkMigrationsThrough(version)
      expect(all, String(version)).toHaveLength(version)
      expect(all.at(-1)?.pg?.length ?? 0, String(version)).toBeGreaterThan(0)
    }
  })

  it('fails to build a version the installed SDK does not define', () => {
    expect(() => sdkMigrationsThrough(10_000)).toThrow(/cannot be built/)
  })
})

describe('the read contract is complete', () => {
  it('has a smoke call, and so a check, for every function the read module exports', () => {
    expect(
      Object.keys(smoke).sort(),
      'src/server/dbos/read.ts exports a function with no check: add a check that calls it to tests/store/read-contract-checks.ts and an entry to its smoke table (README.md, "Adding a schema version to the window", step 4)',
    ).toEqual(exportedReads())
  })

  it('names the feature each check proves, and every declared feature has a check', () => {
    const covered = new Set(readChecks.flatMap((check) => [...check.covers]))
    const declared = new Set<string>(readFeatures)
    expect(
      [...declared].filter((feature) => !covered.has(feature as never)),
      'features declared in tests/store/read-contract-features.ts with no check (add one to tests/store/read-contract-checks.ts)',
    ).toEqual([])
    expect(
      [...covered].filter((feature) => !declared.has(feature)),
      'features a check names that tests/store/read-contract-features.ts does not declare',
    ).toEqual([])
    expect(new Set(readChecks.map((check) => check.key)).size).toBe(readChecks.length)
  })

  it('fails when read.ts gains a sort, a search, a prefix, a contains limit or queue depth with no declared feature', () => {
    const source = readFileSync(join(root, 'src', 'server', 'dbos', 'read.ts'), 'utf8')
    const missing = featureMarkers
      .filter((marker) => marker.pattern.test(source))
      .filter((marker) => !(readFeatures as readonly string[]).includes(marker.feature))
      .map(
        (marker) =>
          `src/server/dbos/read.ts now shows ${marker.what}: add the feature '${marker.feature}' to tests/store/read-contract-features.ts and a check that covers it in tests/store/read-contract-checks.ts (README.md, "Adding a schema version to the window", step 4)`,
      )
    expect(missing).toEqual([])
  })

  it('recognizes a marker in a source that has one', () => {
    const marker = featureMarkers.find((m) => m.feature === 'list.sort')
    expect(marker?.pattern.test('type Input = { order?: string }')).toBe(true)
    expect(marker?.pattern.test('const border = 1')).toBe(false)
  })
})

describe('the write contract is complete', () => {
  it('runs every action the client exports, or lists it with a reason', () => {
    const known = [
      ...new Set([
        ...Object.values(writeActions).map((action) => action.fn),
        ...Object.keys(unexercisedClientExports),
      ]),
    ].sort()
    expect(known).toEqual(exportedActions())
    for (const reason of Object.values(unexercisedClientExports)) {
      expect(reason.length).toBeGreaterThan(10)
    }
  })

  it('names a key grant that is one of the measured write grants for every action', async () => {
    const { writeGrants } = await import('../../src/server/dbos/grants')
    for (const [name, action] of Object.entries(writeActions)) {
      const grant = writeGrants.find((g) => g.table === action.key.table)
      expect(grant?.privileges, name).toContain(action.key.privilege)
    }
  })
})

describe('no code outside src/server/dbos touches DBOS SQL', () => {
  it('holds for the real source tree, and the guard refuses a module that does', () => {
    const src = join(root, 'src')
    expect(scanDirectory(join(src, 'server', 'dbos'))).toEqual([])
    expect(scanActionsDirectory(join(src, 'server', 'actions'))).toEqual([])
    expect(scanImporters(src, join(src, 'server', 'dbos'))).toEqual([])

    const scratch = mkdtempSync(join(tmpdir(), 'read-contract-guard-'))
    const dbos = join(scratch, 'server', 'dbos')
    mkdirSync(dbos, { recursive: true })
    mkdirSync(join(scratch, 'routes'), { recursive: true })
    writeFileSync(
      join(scratch, 'routes', 'bad.tsx'),
      "import { withReadOnlySession } from '../server/dbos/session'\n",
    )
    expect(scanImporters(scratch, dbos).map((v) => v.rule)).toEqual(['database access'])
  })
})

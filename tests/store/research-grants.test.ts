import { describe, expect, it } from 'vitest'
import { mergeGrants, readGrantsFor, writeGrants } from '../../src/server/dbos/grants'
import { loadResearchGrants, parseResearchGrants, readTablesFor } from '../e2e/research/grants.ts'

const research = loadResearchGrants()

describe('the grants of src/server/dbos/grants.ts equal the research SQL', () => {
  it('reads the research SQL as the research counts it: 12 read tables, external_objects from 131, 11 write tables', () => {
    expect(research.readTables).toHaveLength(12)
    expect(research.externalObjectsSince131).toBe(true)
    expect(research.write).toHaveLength(11)
    expect(research.write.find(([table]) => table === 'workflow_output')?.[1]).toEqual([
      'SELECT',
      'DELETE',
    ])
  })

  it.each([125, 130, 131, 132])('read-only tables at schema %i', (version) => {
    const fromCode = readGrantsFor(version).map((g) => [g.table, [...g.privileges]])
    const fromResearch = readTablesFor(research, version).map((table) => [table, ['SELECT']])
    expect(fromCode).toEqual(fromResearch)
  })

  it('write grants table by table and privilege by privilege', () => {
    const fromCode = writeGrants.map((g) => [g.table, [...g.privileges]])
    expect(fromCode).toEqual(research.write)
    expect(mergeGrants(writeGrants)).toHaveLength(research.write.length)
  })
})

describe('the research SQL parser', () => {
  it('ignores comments and schema grants and refuses a read-only grant that is not SELECT', () => {
    const parsed = parseResearchGrants(
      '-- c\nGRANT USAGE ON SCHEMA dbos TO dbosui_ro;\nGRANT SELECT ON dbos.a, dbos.b TO dbosui_ro; -- x\nGRANT SELECT, DELETE ON dbos.a TO dbosui_rw;',
    )
    expect(parsed.readTables).toEqual(['a', 'b'])
    expect(parsed.write).toEqual([['a', ['SELECT', 'DELETE']]])
    expect(() => parseResearchGrants('GRANT INSERT ON dbos.a TO dbosui_ro;')).toThrow(/not SELECT/)
    expect(() => parseResearchGrants('-- nothing')).toThrow(/no grants/)
  })
})

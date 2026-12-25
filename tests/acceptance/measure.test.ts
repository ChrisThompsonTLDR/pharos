import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  containsShapes,
  measureConfigs,
  recipeIndexes,
  renderMeasureMarkdown,
  spread,
  trigramIndex,
} from './measure-plan'

const root = join(import.meta.dirname, '..', '..')
const docs = readFileSync(join(root, 'docs', 'index-recipes.md'), 'utf8')

describe('the measured configurations', () => {
  it('measures no recipe, each of the six, all six and the trigram index', () => {
    expect(measureConfigs.map((config) => config.id)).toEqual([
      'sdk',
      'name',
      'executor',
      'version',
      'status',
      'queue',
      'user',
      'all-six',
      'trigram',
    ])
    expect(measureConfigs.find((config) => config.id === 'all-six')?.indexes).toHaveLength(6)
    expect(measureConfigs.find((config) => config.id === 'sdk')?.indexes).toEqual([])
  })

  it('uses exactly the six statements of docs/index-recipes.md', () => {
    const documented = [
      ...docs.matchAll(/^CREATE INDEX CONCURRENTLY (pharos_ws_\w+_created) (.*);$/gm),
    ].map((match) => `${match[1]} ${match[2]}`)
    const measured = Object.values(recipeIndexes).map((statement) =>
      statement.replace(/^CREATE INDEX CONCURRENTLY /, '').replace(/;$/, ''),
    )
    expect(measured).toEqual(documented)
  })

  it('builds the trigram index on the name column', () => {
    expect(trigramIndex).toContain('USING gin (name gin_trgm_ops)')
  })

  it('times contains-search at 1 hour, 24 hours and 7 days', () => {
    expect(containsShapes.map((shape) => shape.range)).toEqual(
      expect.arrayContaining(['1h', '24h', '7d']),
    )
    expect(new Set(containsShapes.map((shape) => shape.text)).size).toBeGreaterThan(1)
  })
})

describe('spread and the table', () => {
  it('reports median, minimum and maximum', () => {
    expect(spread([3, 1, 2])).toEqual({ median: 2, min: 1, max: 3 })
    expect(spread([5])).toEqual({ median: 5, min: 5, max: 5 })
    expect(() => spread([])).toThrow(RangeError)
  })

  it('states the row count in the table', () => {
    const table = renderMeasureMarkdown({
      rows: 1000000,
      workflows: 100,
      writers: 4,
      rounds: 3,
      write: [],
      contains: [],
    })
    expect(table).toContain('1,000,000 rows')
  })
})

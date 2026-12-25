import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const read = (...parts: string[]) => readFileSync(join(root, ...parts), 'utf8')

describe('the 1,000 schedule frame budget test', () => {
  const spec = read('tests', 'e2e', 'schedule-list-load.supported.spec.ts')
  const probe = read('tests', 'e2e', 'frame-probe.ts')

  it('keeps the product budget at 250 ms for every attempt', () => {
    expect(spec).toMatch(/const budgetMs = 250\b/)
    expect(spec).toContain('expectPhasesWithinBudget(page, budgetMs)')
  })

  it('gives a loaded runner three attempts, and only this test', () => {
    expect(probe).toMatch(/export const loadedRunnerRetries = 2\b/)
    expect(spec).toContain('test.describe.configure({ retries: loadedRunnerRetries })')
    expect(read('tests', 'playwright.config.ts')).not.toMatch(/retries\s*:/)
  })

  it('does not skip the test beyond the schema gate', () => {
    expect(spec.match(/test\.(skip|fixme|fail)\(/g)).toEqual(['test.skip('])
  })

  it('records the attempt number with the phases', () => {
    expect(probe).toContain('test.info().retry')
  })
})

describe('the 1,000 workflow frame budget test', () => {
  const spec = read('tests', 'e2e', 'workflow-list-load.supported.spec.ts')

  it('keeps the product budget at 250 ms for every attempt', () => {
    expect(spec).toMatch(/const budgetMs = 250\b/)
    expect(spec).toContain('expectPhasesWithinBudget(page, budgetMs)')
  })

  it('gives a loaded runner three attempts, and only this file', () => {
    expect(spec).toContain('test.describe.configure({ retries: loadedRunnerRetries })')
  })

  it('does not skip the test', () => {
    expect(spec).not.toMatch(/test\.(skip|fixme|fail)\(/)
  })
})

describe('the 1,000 audit entry frame budget test', () => {
  const spec = read('tests', 'e2e', 'audit-log.auth.spec.ts')

  it('keeps the product budget at 250 ms for every attempt', () => {
    expect(spec).toMatch(/const budgetMs = 250\b/)
    expect(spec).toContain('expectPhasesWithinBudget(page, budgetMs)')
  })

  it('gives a loaded runner three attempts, and only the load test', () => {
    expect(spec.match(/retries: loadedRunnerRetries/g)).toHaveLength(1)
    expect(spec).toMatch(
      /'1,000 loaded audit entries', \(\) => \{\n\s+test\.describe\.configure\(\{ retries: loadedRunnerRetries \}\)/,
    )
  })

  it('does not skip a test', () => {
    expect(spec).not.toMatch(/test\.(skip|fixme|fail)\(/)
  })
})

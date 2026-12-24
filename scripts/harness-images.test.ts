import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  fixtureImageTag,
  runImageFilters,
  runnerImageTag,
  uiImageTag,
} from '../tests/harness/images'

const root = join(import.meta.dirname, '..')
const read = (...parts: string[]) => readFileSync(join(root, ...parts), 'utf8')

describe('the images one harness run tags', () => {
  it('every tag is keyed by the run id', () => {
    expect(fixtureImageTag('py', '2.1.0', 'abc123', '42298pg16')).toBe(
      'dbos-ui-fx-py:2.1.0-abc123-42298pg16',
    )
    expect(fixtureImageTag('ts', '3.0.0', 'abc123', 'noexec')).toMatch(/-noexec$/)
    expect(uiImageTag('42298pg16')).toBe('dbos-ui:e2e-42298pg16')
    expect(runnerImageTag('42298pg16')).toBe('dbos-ui-e2e-runner:42298pg16')
  })

  it('two runs of the same sources never share a fixture image', () => {
    expect(fixtureImageTag('py', '2.1.0', 'abc123', '1pg15')).not.toBe(
      fixtureImageTag('py', '2.1.0', 'abc123', '1pg16'),
    )
  })

  it('the filters cover the UI, runner and both fixture repositories of the run', () => {
    expect(runImageFilters('7pg18')).toEqual([
      'dbos-ui:e2e-7pg18',
      'dbos-ui-e2e-runner:7pg18',
      'dbos-ui-fx-py:*-7pg18',
      'dbos-ui-fx-ts:*-7pg18',
    ])
  })
})

describe('the harness removes its images when it ends', () => {
  const stack = read('tests', 'harness', 'stack.ts')
  const fixtures = read('tests', 'harness', 'fixtures.ts')

  it('down removes the run images after its containers', () => {
    const body = stack.slice(stack.indexOf('export function down'))
    expect(body).toContain('runImageFilters(runId)')
    expect(body).toContain("'rmi'")
    expect(body.indexOf("'rm', '-f', '-v'")).toBeLessThan(body.indexOf("'rmi'"))
  })

  it('fixture images are tagged through the run-keyed function', () => {
    expect(fixtures).toContain('fixtureImageTag(')
    expect(fixtures).not.toMatch(/`dbos-ui-fx-(py|ts):/)
  })
})

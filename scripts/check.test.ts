import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type CheckResult, checks, runChecks } from './check.ts'

const root = join(import.meta.dirname, '..')
const scripts = (
  JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>
  }
).scripts

function fakeRunner(outcomes: Record<string, CheckResult>) {
  const ran: string[] = []
  const run = (script: string): CheckResult => {
    ran.push(script)
    return outcomes[script] ?? { status: 0, output: '' }
  }
  return { ran, run }
}

describe('the list of checks', () => {
  it('runs lint, unit tests, shell tests, contrast, no-Tailwind-Plus and the type check last', () => {
    expect(checks.map((check) => check.script)).toEqual([
      'lint',
      'test',
      'test:shell',
      'check:contrast',
      'check:tailwind-plus',
      'typecheck',
    ])
  })

  it('holds no check that needs a service or a browser', () => {
    const names = checks.map((check) => check.script)
    for (const serviceBound of ['test:shell:browser', 'test:store', 'test:contract', 'test:e2e']) {
      expect(names).not.toContain(serviceBound)
    }
    expect(names.filter((name) => name.startsWith('acceptance:'))).toEqual([])
  })

  it('names only scripts that package.json has', () => {
    for (const check of checks) expect(scripts).toHaveProperty([check.script])
  })

  it('is what the check script runs', () => {
    expect(scripts.check).toBe('node scripts/check.ts')
  })
})

describe('runChecks', () => {
  it('prints one line per check with its command, and the passed count where the check has one', () => {
    const { run } = fakeRunner({
      test: { status: 0, output: ' Test Files  3 passed (3)\n      Tests  1234 passed (1234)\n' },
      'test:shell': { status: 0, output: '      Tests  352 passed (352)\n' },
    })
    const lines: string[] = []
    const code = runChecks(checks, run, (line) => lines.push(line))
    expect(code).toBe(0)
    expect(lines).toEqual([
      'ok    lint: npm run lint',
      'ok    unit tests: npm run test (1234 tests passed)',
      'ok    shell tests: npm run test:shell (352 tests passed)',
      'ok    contrast: npm run check:contrast',
      'ok    no Tailwind Plus: npm run check:tailwind-plus',
      'ok    type check: npm run typecheck',
    ])
  })

  it('stops at the first failure, names it, shows its output and runs no later check', () => {
    const { ran, run } = fakeRunner({
      lint: { status: 1, output: 'scripts/x.test.ts:1 lint/suspicious/noDebugger\n' },
    })
    const lines: string[] = []
    const code = runChecks(checks, run, (line) => lines.push(line))
    expect(code).not.toBe(0)
    expect(ran).toEqual(['lint'])
    expect(lines).toEqual([
      'scripts/x.test.ts:1 lint/suspicious/noDebugger',
      'FAIL  lint: npm run lint (exit 1)',
    ])
  })

  it('fails a test check whose output carries no passed count', () => {
    const { run } = fakeRunner({ test: { status: 0, output: 'no summary here\n' } })
    const lines: string[] = []
    const code = runChecks(checks, run, (line) => lines.push(line))
    expect(code).not.toBe(0)
    expect(lines.at(-1)).toBe('FAIL  unit tests: npm run test (no passed count in its output)')
  })
})

describe('the contributor page', () => {
  const page = readFileSync(join(root, 'docs/checks.md'), 'utf8')
  const named = [...page.matchAll(/`npm run ([\w:-]+)`/g)].map((match) => match[1] as string)

  it('names npm run check and every service-bound command', () => {
    for (const script of [
      'check',
      'test:shell:browser',
      'test:store',
      'test:contract',
      'test:e2e',
      'acceptance:data',
      'acceptance:sweep',
      'acceptance:verdict',
    ]) {
      expect(named).toContain(script)
    }
  })

  it('names only scripts that package.json has', () => {
    for (const script of named) expect(scripts).toHaveProperty([script])
  })

  it('says a test count quoted in a pull request names its command', () => {
    expect(page).toMatch(/test count quoted in a pull request names the command that produced it/)
  })
})

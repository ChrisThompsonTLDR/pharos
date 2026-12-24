import { spawnSync } from 'node:child_process'

export type Check = { name: string; script: string; counted: boolean }
export type CheckResult = { status: number; output: string }

export const checks: Check[] = [
  { name: 'lint', script: 'lint', counted: false },
  { name: 'unit tests', script: 'test', counted: true },
  { name: 'shell tests', script: 'test:shell', counted: true },
  { name: 'contrast', script: 'check:contrast', counted: false },
  { name: 'no Tailwind Plus', script: 'check:tailwind-plus', counted: false },
  { name: 'type check', script: 'typecheck', counted: false },
]

const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')

function passedCount(output: string): number | undefined {
  const match = /^\s*Tests\s+(?:.*?\b)?(\d+) passed/m.exec(output.replace(ansi, ''))
  return match ? Number(match[1]) : undefined
}

export function runChecks(
  list: Check[],
  run: (script: string) => CheckResult,
  print: (line: string) => void,
): number {
  for (const check of list) {
    const command = `npm run ${check.script}`
    const result = run(check.script)
    if (result.status !== 0) {
      print(result.output.replace(ansi, '').trimEnd())
      print(`FAIL  ${check.name}: ${command} (exit ${result.status})`)
      return result.status
    }
    if (!check.counted) {
      print(`ok    ${check.name}: ${command}`)
      continue
    }
    const count = passedCount(result.output)
    if (count === undefined) {
      print(`FAIL  ${check.name}: ${command} (no passed count in its output)`)
      return 1
    }
    print(`ok    ${check.name}: ${command} (${count} tests passed)`)
  }
  return 0
}

function npmRun(script: string): CheckResult {
  const result = spawnSync('npm', ['run', script], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  })
  if (result.error) throw result.error
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  process.exit(runChecks(checks, npmRun, console.log))
}

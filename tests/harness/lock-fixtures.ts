// Regenerates the dependency locks of the fixture images from versions.json.
// Run it after changing an SDK version: node tests/harness/lock-fixtures.ts
// It needs uv and npm on the PATH and network access to PyPI and the npm registry.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const harnessDir = import.meta.dirname
const fixturesDir = join(harnessDir, 'fixtures')
const pythonVersion = '3.15'

type Versions = { fixtures: { python: { sdk: string }; typescript: { sdk: string } }[] }
const versions: Versions = JSON.parse(readFileSync(join(harnessDir, 'versions.json'), 'utf8'))

function run(command: string, args: string[], cwd: string): void {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' })
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with ${result.status}`)
  }
}

function lockPython(sdk: string): void {
  const dir = join(fixturesDir, 'python', 'locks')
  mkdirSync(dir, { recursive: true })
  const input = join(dir, `${sdk}.in`)
  writeFileSync(input, `dbos==${sdk}\n`)
  run(
    'uv',
    [
      'pip',
      'compile',
      `${sdk}.in`,
      '--universal',
      '--generate-hashes',
      '--python-version',
      pythonVersion,
      '--no-header',
      '-o',
      `${sdk}.txt`,
    ],
    dir,
  )
  rmSync(input)
}

function lockTypescript(sdk: string): void {
  const dir = join(fixturesDir, 'ts', 'locks', sdk)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'dbos-ui-fixture',
        private: true,
        type: 'module',
        dependencies: { '@dbos-inc/dbos-sdk': sdk },
      },
      null,
      2,
    )}\n`,
  )
  rmSync(join(dir, 'package-lock.json'), { force: true })
  run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], dir)
}

for (const sdk of new Set(versions.fixtures.map((fixture) => fixture.python.sdk))) {
  lockPython(sdk)
}
for (const sdk of new Set(versions.fixtures.map((fixture) => fixture.typescript.sdk))) {
  lockTypescript(sdk)
}

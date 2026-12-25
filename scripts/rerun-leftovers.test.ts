import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
let bin: string

// A Docker that holds what a job left when its machine stopped, and refuses to make anything beside it.
const stateful = `#!/bin/sh
echo "$*" >> "$FAKE/calls"
case "$*" in
  "compose -p "*" down "*|"rm -f"*) rm -f "$FAKE/left" ;;
  "ps -a"*) [ ! -e "$FAKE/left" ] || echo left ;;
  "volume ls"*|"network rm"*|"network ls"*|"image ls"*|"image rm"*) ;;
  *) [ ! -e "$FAKE/left" ] || echo "the name is already in use" >&2; exit 9 ;;
esac
`

beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), 'rerun-'))
  writeFileSync(join(bin, 'docker'), stateful)
  writeFileSync(join(bin, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n')
  for (const tool of ['docker', 'timeout']) chmodSync(join(bin, tool), 0o755)
  writeFileSync(join(bin, 'left'), '')
})

afterEach(() => rmSync(bin, { recursive: true, force: true }))

function rerun(command: string[], env: Record<string, string> = {}) {
  const [program, ...args] = command as [string, ...string[]]
  const { stderr } = spawnSync(program, args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: bin, ...env },
  })
  return { stderr, calls: readFileSync(join(bin, 'calls'), 'utf8').trim().split('\n') }
}

const images = {
  STORE_PG_IMAGE: 'postgres:19.0-alpine',
  DBOS_PG_IMAGE: 'postgres:19.0-alpine',
  OLD_PG_IMAGE: 'postgres:14.25-alpine',
  STORE_PG_MAJOR: '19',
  DBOS_PG_MAJOR: '19',
  STORE_SUITE: 'contract',
}

describe('a rerun of a job whose machine stopped under it', () => {
  it.each<[name: string, command: string[], env: Record<string, string>, first: RegExp]>([
    ['the store tests', ['scripts/run-store-tests.sh', '1pg19c'], images, /^create --name /],
    [
      'the shell browser tests',
      ['scripts/run-shell-browser-tests.sh', '1'],
      {},
      /^network create /,
    ],
    ['the image check', ['scripts/verify-image.sh', 'image', '1'], {}, /^network create /],
    [
      'the quick start',
      ['scripts/verify-quick-start.sh', 'image', '1'],
      {},
      /^compose -f compose\.example\.yaml up /,
    ],
    [
      'the harness',
      ['node', 'tests/harness/cli.ts', 'e2e'],
      { E2E_RUN_ID: 'unit1', FIXTURE_EXECUTORS: 'none' },
      /^(build|network create|run) /,
    ],
  ])('%s: removes what is left before it makes anything', (_, command, env, first) => {
    const { stderr, calls } = rerun(command, env)
    expect(stderr).not.toContain('already')
    expect(
      calls.find((call) => first.test(call)),
      calls.join('\n'),
    ).toBeDefined()
  })
})

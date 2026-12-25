import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { docker, dockerResult } from '../tests/harness/docker'

vi.setConfig({ testTimeout: 30_000 })

let bin: string

function fakeDocker(script: string) {
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\n${script}\n`)
  chmodSync(join(bin, 'docker'), 0o755)
}

beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), 'harness-docker-'))
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(bin, { recursive: true, force: true })
})

describe('a docker command that ends before it reads its input', () => {
  const args = ['exec', '-i', 'gone', 'psql']
  const input = 'x'.repeat(8 * 1024 * 1024)

  it('is reported as its own failure', () => {
    fakeDocker('echo "No such container: gone" >&2; exit 3')
    expect(() => docker(args, input)).toThrow(
      'docker exec -i gone failed (3): No such container: gone',
    )
    expect(dockerResult(args, input)).toEqual({
      code: 3,
      stdout: '',
      stderr: 'No such container: gone\n',
    })
  })

  it('is still an error when it says that it succeeded', () => {
    fakeDocker('exit 0')
    expect(() => docker(args, input)).toThrow('EPIPE')
  })
})

describe('down', () => {
  const down = () =>
    spawnSync(process.execPath, ['tests/harness/cli.ts', 'down'], {
      cwd: join(import.meta.dirname, '..'),
      encoding: 'utf8',
      env: { ...process.env, E2E_RUN_ID: 'unit7' },
    })

  // Holds what a killed fixture build leaves, next to what another run owns.
  const daemon = (networkRm: string) => {
    const state = join(bin, 'state')
    writeFileSync(
      state,
      [
        'container fxbuild-unit7 fxbuild-unit7-pg',
        'network fxbuild-unit7 pharos-fxbuild-unit7',
        'container fxbuild-unit77 fxbuild-unit77-pg',
        'network fxbuild-unit77 pharos-fxbuild-unit77',
        '',
      ].join('\n'),
    )
    fakeDocker(`
state="${state}"
list() { awk -v kind="$1" -v run="$2" '$1 == kind && $2 == run { print $3 }' "$state"; }
remove() { for name in "$@"; do grep -v " $name$" "$state" > "$state.new"; mv "$state.new" "$state"; done; }
case "$*" in
  "ps -aq --filter label=pharos-e2e.run="*) list container "\${4#*run=}" ;;
  "network ls "*"--filter label=pharos-e2e.run="*) for last; do :; done; list network "\${last#*run=}" ;;
  "rm -f -v "*) shift 3; remove "$@" ;;
  "network rm "*) shift 2; ${networkRm} ;;
esac`)
    return () => readFileSync(state, 'utf8').trim().split('\n')
  }

  it('removes what a killed fixture build left, and nothing of another run', () => {
    const left = daemon('remove "$@"')
    const done = down()
    expect(done.stderr).toBe('')
    expect(done.status).toBe(0)
    expect(left()).toEqual([
      'container fxbuild-unit77 fxbuild-unit77-pg',
      'network fxbuild-unit77 pharos-fxbuild-unit77',
    ])
  })

  it('fails when a network of the run cannot be removed', () => {
    daemon('echo "network has active endpoints" >&2; exit 1')
    const done = down()
    expect(done.stderr).toContain('network has active endpoints')
    expect(done.status).toBe(1)
  })
})

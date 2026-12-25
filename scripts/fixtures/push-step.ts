import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from '../test-repo.ts'

const scripts = join(import.meta.dirname, '..')

export function stepScript(workflow: string, name: string): string {
  const step = workflow.split(/^ {6}- /m).find((part) => part.startsWith(`name: ${name}\n`))
  const body = step?.split(/^ {8}run: \|\n/m)[1]
  if (body === undefined) throw new Error(`no step "${name}" with a script`)
  return body.replace(/^ {10}/gm, '')
}

/** Runs the push step of a release workflow in a repository that has the release tags, with a stand-in for docker. */
export function runPushStep(
  script: string,
  { releases, env }: { releases: string[]; env: Record<string, string> },
) {
  const dir = mkdtempSync(join(tmpdir(), 'push-step-'))
  try {
    const repository = join(dir, 'repository')
    const bin = join(dir, 'bin')
    mkdirSync(join(repository, 'scripts'), { recursive: true })
    git(repository, 'init', '-q')
    git(repository, 'commit', '-q', '--allow-empty', '-m', 'one')
    git(repository, 'remote', 'add', 'origin', repository)
    for (const release of releases) git(repository, 'tag', release)
    for (const name of ['release-image-tags.ts', 'set-release-version.ts']) {
      cpSync(join(scripts, name), join(repository, 'scripts', name))
    }
    mkdirSync(bin)
    const log = join(dir, 'docker.log')
    writeFileSync(
      join(bin, 'docker'),
      `#!/bin/sh\necho "$*" >> "${log}"\nif [ "$1" = login ]; then cat > /dev/null; fi\n`,
    )
    chmodSync(join(bin, 'docker'), 0o755)
    const done = spawnSync('bash', ['-c', script], {
      cwd: repository,
      encoding: 'utf8',
      env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` },
    })
    const calls = readFileSync(log, 'utf8').split('\n')
    const of = (command: string) =>
      calls.filter((call) => call.startsWith(`${command} `)).map((call) => call.split(' ').at(-1))
    return {
      status: done.status,
      output: done.stdout + done.stderr,
      pushed: of('push'),
      pulled: of('pull'),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

import { execFile, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { join, matchesGlob, relative } from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'
import { beforeAll, describe, expect, test } from 'vitest'
import config from '../vitest.config.ts'
import { environment, git, makeSmallRepository, Repo, scratch } from './test-repo.ts'
import { SUITES } from './test-suites.ts'

makeSmallRepository()

// Takes the place of Docker. It writes each call to docker.log, reads all of its input where docker does (`-i`,
// `cp -`), and answers as the harness needs it. With HANG in a call it says so in beats.log and stays there, for HANG_FOR seconds.
const FAKE_DOCKER = `#!/bin/sh
call="$*"
echo "$call" >> "$FAKE/docker.log"
input="$FAKE/input-$$"
case "$call" in *" -i "*|"cp - "*) cat > "$input" ;; esac
case "$call" in *"$HANG"*) [ -z "$HANG" ] || { echo > beats.log; exec sleep "\${HANG_FOR:-30}"; } ;; esac
case "$call" in
  *" seed-crash-start") exit 17 ;;
  *" seed-crash-recover") mkdir "$FAKE/$(echo "$call" | sed 's/.*--name \\([^ ]*\\) .*/\\1/')" 2> /dev/null && exit 17 ;;
  *" -d dbos_v"*)
    case "$(cat "$input")" in
      *dbos_migrations*) echo "$call" | sed 's/.* dbos_v\\([0-9]*\\) .*/\\1/' ;;
      *information_schema.tables*)
        for table in status input output schedules; do echo "workflow_$table"; done
        for table in operation_outputs queues dbos_migrations; do echo "$table"; done ;;
    esac ;;
  inspect*) echo running ;;
  "network ls "*run=fxbuild-*) echo "pharos-\${call##*run=}" ;;
  "network ls "*run=*) echo "pharos-e2e-\${call##*run=}" ;;
  *E2E_DELIBERATE_FAILURE*) echo > "$FAKE/deliberate" ;;
  logs*) echo 'serving 1' ;;
  wait*) if [ -e "$FAKE/deliberate" ]; then echo 1; else echo 0; fi ;;
esac
exit 0
`

const read = (file: string) => readFileSync(file, 'utf8')

// The public repository leaves out the files of the private CI, and with them the cases that change one.
const privateCi = existsSync('.gitea')

describe.concurrent("this repository's own list", () => {
  const files = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    env: environment,
  })
    .stdout.split('\0')
    .filter((file) => file && existsSync(file))
  const all = (glob: string) => files.filter((file) => matchesGlob(file, glob)).sort()
  let own: Repo

  beforeAll(() => {
    const root = scratch('own')
    for (const file of files) cpSync(file, join(root, file))
    git(root, 'init', '-q', '-b', 'main')
    own = new Repo(root).write({ '.git/info/exclude': 'node_modules\n*.log\n' }).asMain()
  })

  /** A working tree of its own for one test, with the packages. */
  function tree() {
    const root = scratch('own')
    git(own.root, 'worktree', 'add', '-q', '--detach', root)
    symlinkSync(realpathSync('node_modules'), join(root, 'node_modules'))
    return new Repo(root).write({
      // The specs import these, and only `npm ci --prefix tests` installs them.
      'tests/node_modules/dbos-sdk-v4/index.js': 'exports.DBOSClient = class {}',
      'tests/node_modules/@axe-core/playwright/index.js': 'module.exports = class {}',
    })
  }

  async function choice(changed: string, ...args: string[]) {
    const { out, err } = await tree()
      .write({ [changed]: `${read(changed)}\n` })
      .list(...args)
    expect(err).not.toContain('cannot be computed')
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => line.replace(/\t.*$/, ''))
  }

  test.each(SUITES.map((suite) => [suite.name, suite] as const))(
    'names for the suite %s the files that its configuration takes',
    async (_, { config = '', files: globs, playwright }) => {
      const listed = files.filter((file) => globs.some((glob) => matchesGlob(file, glob))).sort()
      expect(listed).not.toEqual([])
      const { root } = tree()
      const ask = async (...args: string[]) => {
        const env = { ...environment, ...playwright }
        return stripVTControlCharacters(
          (await promisify(execFile)('npx', args, { cwd: root, env, maxBuffer: 64 * 1024 * 1024 }))
            .stdout,
        )
      }
      if (!playwright) {
        const taken = await ask('vitest', 'list', '--filesOnly', '-c', config)
        // Where a configuration has projects, each line starts with the project's name.
        const names = taken.split('\n').filter(Boolean)
        expect(names.map((name) => name.replace(/^\[[\w-]+\] /, '')).sort()).toEqual(listed)
        return
      }
      const list = ['playwright', 'test', '-c', config, '--list', '--reporter=json']
      const { suites, errors, config: used } = JSON.parse(await ask(...list))
      expect(errors).toEqual([])
      const taken = suites.map(({ file }: { file: string }) =>
        relative(root, join(used.rootDir, file)),
      )
      expect(taken.sort()).toEqual(listed)
    },
  )

  test('leaves no file out that is named like a test', () => {
    const named = files.filter((file) => /\.(test|spec|browser|sweep)\.[cm]?[jt]sx?$/.test(file))
    const isListed = (file: string) =>
      SUITES.some((suite) => suite.files.some((glob) => matchesGlob(file, glob)))
    expect(named.filter((file) => !isListed(file))).toEqual([])
  })

  const e2e = (...names: string[]) => names.map((name) => `tests/e2e/${name}.spec.ts`).sort()
  const ALWAYS = ['fixtures.harness', 'home.ui', 'postgres-version.harness', 'roles.harness']
  const EVERY_SCREEN = ['accessibility.supported', 'keyboard.supported', 'narrow-widths.supported']

  type Choice = [changed: string, suite: string, chosen: string[], left: string[]]
  test.each<Choice>(
    [
      [
        'src/untrusted/escapeInvisible.ts',
        'unit',
        ['src/untrusted/escapeInvisible.test.ts'],
        ['scripts/check.test.ts'],
      ],
      [
        'src/components/queues/QueueTable.tsx',
        'shell',
        ['tests/shell/queues.test.tsx'],
        ['tests/shell/contrast.test.ts'],
      ],
      ['scripts/check.ts', 'unit', ['scripts/check.test.ts'], ['scripts/docs.test.ts']],
      [
        'docs/spec14/index.md',
        'unit',
        ['scripts/build-docs.test.ts', 'scripts/decision-record.test.ts'],
        ['scripts/check.test.ts'],
      ],
      [
        'migrations/1795140000000_store-meta.sql',
        'unit',
        ['src/server/migrations.test.ts', 'scripts/check-migration-order.test.ts'],
        ['scripts/docs.test.ts'],
      ],
      [
        '.gitea/workflows/store.yml',
        'unit',
        [
          'scripts/workflow-jobs.test.ts',
          'scripts/test-suites.gitea.test.ts',
          'tests/contract/store-workflow.gitea.test.ts',
        ],
        ['src/server/migrations.test.ts'],
      ],
      [
        'tests/harness/versions.json',
        'unit',
        ['scripts/fixture-locks.test.ts'],
        ['scripts/check.test.ts'],
      ],
      [
        'scripts/ci-preflight.sh',
        'unit',
        ['scripts/ci-preflight.test.ts'],
        ['src/server/migrations.test.ts'],
      ],
    ].filter(([changed]) => privateCi || existsSync(changed as string)) as Choice[],
  )('%s selects in the suite %s', async (changed, suite, chosen, left) => {
    const tests = await choice(changed, '--suite', suite)
    expect(tests).toEqual(expect.arrayContaining(chosen))
    expect(tests.filter((file) => left.includes(file))).toEqual([])
  })

  const store = all('tests/store/*.test.ts')
  const shell = all('tests/shell/*.browser.ts')
  const specs = all('tests/e2e/*.spec.ts')

  test.each<[changed: string, chosen: string[]]>([
    [
      'src/routes/queues.tsx',
      [...e2e(...ALWAYS, ...EVERY_SCREEN, 'queues.supported'), ...shell, ...store],
    ],
    ['src/server/store.ts', [...specs, ...shell, ...store]],
    ['docs/operations.md', []],
    ['docs/database-roles.md', store],
    ['src/server/migrations.test.ts', []],
    ['tests/e2e/queues.supported.spec.ts', e2e(...ALWAYS, 'queues.supported')],
    ['tests/store/users.test.ts', ['tests/store/users.test.ts']],
    ['tests/shell/shell.browser.ts', ['tests/shell/shell.browser.ts']],
  ])(
    '%s selects the browser and store tests that scripts/select-tests.ts names',
    async (changed, chosen) => {
      const tests = await choice(changed)
      expect(tests.filter((file) => [...store, ...shell, ...specs].includes(file))).toEqual(chosen)
    },
  )

  test.each([
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'vitest.config.ts',
    'scripts/test-suites.ts',
    'scripts/select-tests.ts',
    'scripts/test-map.json',
    'scripts/run-store-tests.sh',
    'scripts/run-shell-browser-tests.sh',
    'tests/harness/cli.ts',
  ])('%s selects everything', async (changed) => {
    const merged = SUITES.filter((suite) => suite.afterMerge)
    expect(await choice(changed)).toEqual(
      merged.flatMap((suite) => suite.files.flatMap(all)).sort(),
    )
  })

  test('npm test with a file name is refused, with the form that runs single files', () => {
    const args = ['test', '--', 'scripts/check.test.ts']
    const options = { cwd: tree().root, encoding: 'utf8', env: environment } as const
    const { status, stderr } = spawnSync('npm', args, options)
    expect(stripVTControlCharacters(stderr)).toContain('scripts/test FILE')
    expect(status).toBe(2)
  })

  /** A copy of this repository with a stand-in for Docker, and what that was called with. */
  // The stand-ins and their logs stay outside the tree, which the run scripts archive with tar.
  function withDocker(docker = FAKE_DOCKER) {
    const copy = tree()
    const fake = scratch('fake')
    new Repo(fake).write({ docker, timeout: '#!/bin/sh\nshift\nexec "$@"\n' })
    for (const tool of ['docker', 'timeout']) chmodSync(join(fake, tool), 0o755)
    const env = { PATH: `${fake}:${process.env.PATH}`, FAKE: fake, HANG: '' }
    const calls = () => {
      const log = join(fake, 'docker.log')
      const made = existsSync(log) ? readFileSync(log, 'utf8').split('\n') : []
      rmSync(log, { force: true })
      return (text: string) => made.filter((call) => call.includes(text))
    }
    return { copy, env, calls }
  }

  test('runs the chosen store, contract and shell browser files in their containers, on the servers of a pull request', async () => {
    const { copy, env, calls } = withDocker()
    const named = [
      'tests/shell/shell.browser.ts',
      'tests/store/users.test.ts',
      'tests/store/read-contract.test.ts',
    ]
    const { code, err } = await copy.command(named, { env })
    expect(err).toContain('every test file passed')
    expect(code).toBe(0)
    const made = calls()
    expect(made('npx ').map((call) => call.replace(/^.* npx /, ''))).toEqual([
      'playwright test --config tests/shell/playwright.config.ts /shell\\.browser\\.ts$',
      'vitest run -c vitest.store.config.ts tests/store/users.test.ts',
      'vitest run -c vitest.contract.config.ts tests/store/read-contract.test.ts',
    ])
    expect(made('npm run build')).toHaveLength(2)

    const started = made('run -d --name pharos-store-pg')
    expect(started).toHaveLength(6)
    expect(started.filter((call) => call.includes(' postgres:19.0-alpine@sha256:'))).toHaveLength(4)
    expect(started.filter((call) => call.includes(' postgres:14.25-alpine@sha256:'))).toHaveLength(
      2,
    )
    const majors = 'PHAROS_TEST_STORE_PG_MAJOR=19 -e PHAROS_TEST_DBOS_PG_MAJOR=19 '
    expect(made(majors)).toHaveLength(2)

    const all = await copy.command(['--all', '--suite', 'contract'], { env })
    expect(all.code).toBe(0)
    expect(calls()('npx ')[0]).toMatch(/ npx vitest run -c vitest\.contract\.config\.ts$/)
  })

  test('runs the chosen specs through the harness, under a name of the run', async () => {
    const { copy, env, calls } = withDocker()
    const { code, err } = await copy.command(['tests/e2e/queues.supported.spec.ts'], { env })
    expect(err).toContain('every test file passed')
    expect(code).toBe(0)
    const runs = calls()('npx playwright test')
    expect(runs).toHaveLength(2)
    expect(runs[0]).toMatch(/ npx playwright test \/e2e\/queues\\\.supported\\\.spec\\\.ts\$$/)
    expect(runs[0]).toMatch(/--name pharos-e2e-test\d+-runner /)
    expect(runs[1]).toContain('E2E_DELIBERATE_FAILURE=1')
  })

  test.each<[suite: string, file: string, during: string, removed: RegExp]>([
    [
      'store',
      'tests/store/users.test.ts',
      'npx vitest run',
      /^rm -f -v pharos-store-node-(\d+) .*pharos-store-pg-\1 /m,
    ],
    [
      'shell-browser',
      'tests/shell/shell.browser.ts',
      'npx playwright test',
      /^rm -f pharos-shell-run-(\d+) pharos-shell-pg-\1$/m,
    ],
    [
      'e2e',
      'tests/e2e/queues.supported.spec.ts',
      'logs -f',
      /^ps -aq --filter label=pharos-e2e.run=test\d+$/m,
    ],
    [
      'e2e',
      'tests/e2e/queues.supported.spec.ts',
      'seed-crash-start',
      /^ps -aq --filter label=pharos-e2e\.run=fxbuild-test(\d+)$[\s\S]*^network rm pharos-fxbuild-test\1$/m,
    ],
  ])(
    'a stop of the suite %s (%s) during "%s" removes its containers',
    async (_, file, during, removed) => {
      const { copy, env, calls } = withDocker()
      const stopped = await copy.stop('SIGTERM', [file], { env: { ...env, HANG: during } })
      expect(stopped.err).toContain('stopped by SIGTERM before the end')
      expect(stopped.err).not.toContain('can be left')
      expect(stopped.code).toBe(143)
      const after = calls()('')
      const last = after.slice(after.findLastIndex((call) => call.includes(during)))
      expect(last.join('\n')).toMatch(removed)
    },
  )

  // As in scripts/test FILE | head: the run writes again after the call that HANG holds for 2 seconds.
  test.each<[suite: string, file: string, during: string, removed: RegExp[]]>([
    [
      'e2e',
      'tests/e2e/queues.supported.spec.ts',
      'seed-crash-start',
      [
        /^ps -aq --filter label=pharos-e2e\.run=fxbuild-test(\d+)$[\s\S]*^network rm pharos-fxbuild-test\1$/m,
        /^network rm pharos-e2e-test\d+$/m,
        /^image ls -q --filter reference=pharos-fx-py:\*-test\d+$/m,
      ],
    ],
    [
      'store',
      'tests/store/users.test.ts',
      'npx vitest run',
      [/^network rm pharos-store-net-\d+$/m],
    ],
  ])(
    'a closed output of the suite %s stops its run as a signal does, and removes what the run made',
    async (_, file, during, removed) => {
      const { copy, env, calls } = withDocker()
      const closed = await copy.closeOutput([file], {
        env: { ...env, HANG: during, HANG_FOR: '2' },
      })
      expect(closed.err).toContain('stopped by SIGPIPE before the end')
      expect(closed.err).not.toContain('can be left')
      expect(closed.code).toBe(128 + 13)
      const after = calls()('')
      const last = after.slice(after.findLastIndex((call) => call.includes(during))).join('\n')
      for (const call of removed) expect(last).toMatch(call)
    },
  )

  test('gives the removal after a stop a time limit', async () => {
    const { copy, env } = withDocker()
    const options = { env: { ...env, HANG: 'ps -aq', SCRIPTS_TEST_REMOVAL_SECONDS: '1' } }
    const started = Date.now()
    const stopped = await copy.stop('SIGTERM', ['tests/e2e/queues.supported.spec.ts'], options)
    expect(stopped.err).toContain('removes the containers of this run, for up to 1 seconds')
    expect(stopped.err).toContain(
      'failed (no answer in 1 seconds), so containers of this run can be left',
    )
    expect(stopped.code).toBe(143)
    expect(Date.now() - started).toBeLessThan(20_000)
  })

  test('takes the servers that the session names over those of a pull request', async () => {
    const { copy, env, calls } = withDocker()
    const own = 'postgres:15.15-alpine'
    const { code } = await copy.command(['tests/store/users.test.ts'], {
      env: { ...env, STORE_PG_IMAGE: own, STORE_PG_MAJOR: '15' },
    })
    expect(code).toBe(0)
    const started = calls()(`run -d --name pharos-store-pg-`)
    expect(started.filter((call) => call.includes(` ${own} `)).length).toBeGreaterThan(0)
    expect(calls()('')).toEqual([])
  })

  test('without Docker names the suites that need it and how to get it, and still runs the others', async () => {
    const { copy, env } = withDocker('#!/bin/sh\nexit 1\n')
    const named = [
      'scripts/screens.test.ts',
      'tests/e2e/home.ui.spec.ts',
      'tests/store/users.test.ts',
      'tests/acceptance/run.sweep.ts',
    ]
    const { code, out, err } = await copy.command(named, { env })
    for (const suite of ['e2e', 'store'])
      expect(err).toContain(
        `suite ${suite} did not run, it needs a running Docker (https://docs.docker.com/`,
      )
    expect(err).toContain(
      'suite acceptance did not run, it needs the generated data and the ACCEPT_* variables',
    )
    expect(err).toContain('Its files: tests/e2e/home.ui.spec.ts')
    expect(out).toMatch(/Test Files +1 passed/)
    expect(code).toBe(1)
  })
})

test("runs the command's own tests after the app's other unit tests, which they would slow", async () => {
  const { stdout } = await promisify(execFile)('npx', ['vitest', 'list', '--filesOnly'], {
    env: environment,
  })
  const own = stripVTControlCharacters(stdout)
    .split('\n')
    .filter((line) => line.startsWith('[command] '))
  expect(own.map((line) => line.slice('[command] '.length)).sort()).toEqual([
    'scripts/test-choice.test.ts',
    'scripts/test-containers.test.ts',
    'scripts/test-run.test.ts',
    'scripts/test-suites.test.ts',
  ])
  const projects = (config.test?.projects ?? []) as { test: { name: string; sequence?: object } }[]
  const order = projects.map(({ test }) => [test.name, test.sequence ?? {}])
  expect(order).toEqual([
    ['unit', {}],
    ['command', { groupOrder: 1 }],
  ])
})

test('every npm script that runs tests calls the command', () => {
  const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
  const runners = Object.entries(scripts).filter(([, line]) =>
    /vitest|playwright|scripts\/test/.test(line),
  )
  expect(Object.fromEntries(runners)).toEqual({
    test: 'scripts/test --all --suite unit',
    'test:shell': 'scripts/test --all --suite shell',
    'test:shell:browser': 'scripts/test --all --suite shell-browser',
    'test:store': 'scripts/test --all --suite store',
    'test:contract': 'scripts/test --all --suite contract',
    'test:e2e': 'scripts/test --all --suite e2e',
    'acceptance:sweep': 'scripts/test --all --suite acceptance',
  })
})

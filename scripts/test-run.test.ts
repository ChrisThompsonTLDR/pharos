import { chmodSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { BEATS, FILES, lines, logs, makeSmallRepository, repo, UNIT } from './test-repo.ts'

makeSmallRepository()

describe.concurrent('a run', () => {
  const failing =
    "import { test } from 'vitest'\ntest('fails', () => { throw new Error('on purpose') })\n"

  test('of named files: these only, from any folder, with paths from the repository root', async () => {
    const changed = repo().write({ 'src/low.ts': 'export const low = 1 // edited\n' })
    const { code, ran } = await changed.command(
      ['test/high.test.ts', './test/high.test.ts', 'test/light/plain.test.ts'],
      { cwd: join(changed.root, 'src') },
    )
    expect(code).toBe(0)
    expect(ran).toEqual(['test/high.test.ts', 'test/light/plain.test.ts'])
  })

  test('of a file that only a suite outside the choice has', async () => {
    expect(await repo().command(['test/web/page.e2e.ts'])).toMatchObject({
      code: 0,
      ran: ['build undefined', 'test/web/page.e2e.ts'],
    })
    expect(await repo().command(['lab/run.sh'])).toMatchObject({ code: 0, ran: ['lab/run.sh'] })
  })

  test('of the choice: prints it, then runs it', async () => {
    const { code, out, ran } = await repo()
      .write({ 'src/low.ts': 'export const low = 1 // edited\n' })
      .command([])
    expect(
      out.startsWith(
        lines(
          ['test/high.test.ts', 'affected', 'src/low.ts'],
          ['test/low.test.ts', 'affected', 'src/low.ts'],
        ),
      ),
    ).toBe(true)
    expect(code).toBe(0)
    expect(ran).toEqual(['test/high.test.ts', 'test/low.test.ts'])
  })

  test('of everything: each test file of the suites that run after a merge, or of one suite', async () => {
    const unchanged = repo()
    expect(await unchanged.command(['--all'])).toMatchObject({
      code: 0,
      ran: ['build undefined', ...UNIT],
    })
    expect(await unchanged.command(['--all', '--suite', 'light'])).toMatchObject({
      code: 0,
      ran: ['test/light/plain.test.ts'],
    })
    expect(await unchanged.command(['--all', '--suite', 'web'])).toMatchObject({
      code: 0,
      ran: ['build undefined', 'test/web/page.e2e.ts'],
    })
  })

  test('of everything fails without a single test file', async () => {
    const { code, err } = await repo().remove('lab/run.sh').command(['--all', '--suite', 'lab'])
    expect(err).toContain('no test file found')
    expect(code).toBe(1)
  })

  test('builds first when a test of any suite uses the build', async () => {
    const changed = repo().write({ '.output/main.ts': 'an old build\n' })
    expect((await changed.command(['test/low.test.ts'])).ran).toEqual(['test/low.test.ts'])
    expect(await changed.command(['test/built.test.ts'])).toMatchObject({
      code: 0,
      ran: ['build undefined', 'test/built.test.ts'],
    })
    const app = repo().write({ 'src/app/main.ts': 'export const app = 2\n' })
    expect(await app.command([])).toMatchObject({
      code: 0,
      ran: ['build undefined', 'test/built.test.ts'],
    })
    const second = await changed.command(['test/light/plain.test.ts', 'test/built.test.ts'])
    expect(second).toMatchObject({
      code: 0,
      ran: ['build undefined', 'test/built.test.ts', 'test/light/plain.test.ts'],
    })
  })

  test('fails when the build fails, names the suites that need it, and still runs the others', async () => {
    const files = [
      'test/light/plain.test.ts',
      'test/low.test.ts',
      'test/built.test.ts',
      'test/web/page.e2e.ts',
      'lab/run.sh',
    ]
    const { code, err, ran } = await repo().command(files, { env: { BREAK_BUILD: '1' } })
    expect(err).toContain(
      'npm run build failed (exit code 1), so these suites did not run: unit, web',
    )
    expect([code, ran]).toEqual([1, ['lab/run.sh', 'test/light/plain.test.ts']])
  })

  test('fails when a test fails, names the suite and what it needs, and still runs the other suites', async () => {
    const changed = repo().write({
      'test/light/plain.test.ts': failing,
      'lab/inner.sh': 'exit 3\n',
    })
    const { code, err, ran } = await changed.command([
      'test/light/plain.test.ts',
      'test/low.test.ts',
      'lab/run.sh',
    ])
    expect(code).toBe(1)
    expect(ran).toEqual(['test/low.test.ts'])
    expect(err).toMatch(/suite light failed.*nothing/)
    expect(err).toMatch(/suite lab failed.*a lab/)
    expect(err).not.toContain('suite unit failed')
  })

  test('fails when a signal kills the runner', async () => {
    const killed = repo().write({
      'test/kills.test.ts': "process.kill(process.ppid, 'SIGKILL')\n",
      'lab/run.sh': 'echo 1 check passed\nkill -9 $$\n',
    })
    for (const file of ['test/kills.test.ts', 'lab/run.sh']) {
      const { code, err } = await killed.command([file])
      expect(err).toMatch(/suite (unit|lab) failed .*SIGKILL/)
      expect(code).toBe(1)
    }
  })

  test('fails for a file without a test and for one that ends the process, also beside a passing file', async () => {
    for (const text of ['export const nothing = 1\n', 'process.exit(0)\n']) {
      const changed = repo().write({ 'test/empty.test.ts': text })
      for (const files of [['test/empty.test.ts'], ['test/empty.test.ts', 'test/low.test.ts']]) {
        expect((await changed.command(files)).code).toBe(1)
      }
    }
  })

  test('fails for a script that does not say how many checks passed, and passes its output on', async () => {
    for (const [script, code] of [
      ['', 1],
      ['echo 0 checks passed\n', 1],
      ['echo 2 checks passed\necho more\n', 1],
      ['echo first\necho 12 checks passed\n', 0],
    ] as const) {
      const done = await repo().write({ 'lab/run.sh': script }).command(['lab/run.sh'])
      expect([script, done.code]).toEqual([script, code])
      if (code === 0) expect(done.out).toBe('first\n12 checks passed\n')
      else expect(done.err).toMatch(/lab\/run\.sh .* counts as a file without a test/)
    }
  })

  test('fails for a file that the table has and the configuration does not take', async () => {
    const suites = String(FILES['scripts/test-suites.ts']).replace(
      "files: ['test/**/*.test.ts']",
      "files: ['test/**/*.{test,spec}.ts']",
    )
    const changed = repo().write({
      'scripts/test-suites.ts': suites,
      'test/lost.spec.ts': logs('test/lost.spec.ts'),
    })
    for (const args of [['test/lost.spec.ts', 'test/low.test.ts'], ['--all']]) {
      const { code, err, ran } = await changed.command(args)
      expect(err).toMatch(/vitest\.config\.ts does not take test\/lost\.spec\.ts/)
      expect(code).toBe(1)
      expect(ran).toContain('test/low.test.ts')
    }
    expect(await changed.command(['test/lost.spec.ts'])).toMatchObject({ code: 1, ran: [] })
  })

  test('without Vitest names it, and still runs what does not need it', async () => {
    const changed = repo()
    rmSync(join(changed.root, 'node_modules'), { recursive: true })
    const { code, err, ran } = await changed.command(['lab/run.sh', 'test/low.test.ts'])
    expect(err).toContain("Cannot find package 'vitest'")
    expect(code).toBe(1)
    expect(ran).toEqual(['lab/run.sh'])
  })

  test('does not hand the variables of a git hook to a test', async () => {
    const changed = repo().write({
      'test/hook.test.ts':
        "import { expect, test } from 'vitest'\ntest('hook', () => expect(process.env.GIT_DIR).toBe(undefined))\n",
    })
    const { code } = await changed.command(['test/hook.test.ts'], {
      env: { GIT_DIR: join(changed.root, '.git') },
    })
    expect(code).toBe(0)
  })

  // In a terminal Vitest asks whether to install such a package, and ends with 0 when it gets no answer.
  test('fails when the configuration needs a package that is not there, and names it, also in a terminal', async () => {
    const changed = repo().write({
      'vitest.config.ts':
        "export default { test: { include: ['test/**/*.test.ts'], environment: 'happy-dom' } }\n",
    })
    const terminal = {
      NODE_OPTIONS: '--import=data:text/javascript,process.stdout.isTTY=true',
      CI: '',
      GITHUB_ACTIONS: '',
    }
    const { code, err } = await changed.command(['--all'], { env: terminal })
    expect(err).toContain('happy-dom')
    expect(err).toContain('suite unit failed')
    expect(code).toBe(1)
  })
})

describe.concurrent('a signal to the command alone', () => {
  test.each<[NodeJS.Signals, number]>([
    ['SIGHUP', 129],
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ])(
    '%s ends the run and all that it started, with code %i, and says how to go on',
    async (signal, code) => {
      const slow = repo().write({
        'test/slow.test.ts': `${BEATS}\nimport { test } from 'vitest'\ntest('never ends', () => new Promise(() => {}), 30_000)\n`,
      })
      const stopped = await slow.stop(signal, ['test/slow.test.ts', 'lab/run.sh'])
      expect(stopped).toMatchObject({ code, alive: false, ran: '' })
      expect(stopped.err).toContain(`stopped by ${signal}`)
      expect(stopped.err).toContain('scripts/test test/slow.test.ts lab/run.sh')
    },
  )

  test('ends the run also after a configuration failed while others were open', async () => {
    const broken = repo().write({
      'vitest.light.config.ts': "throw new Error('broken on purpose')\n",
      'test/a.test.ts': `${BEATS}\nawait new Promise(() => {})\n`,
    })
    const stopped = await broken.stop('SIGTERM', [])
    expect(stopped).toMatchObject({ code: 143, alive: false })
    expect(stopped.err).toContain('stopped by SIGTERM')
  })

  test('ends the command while it chooses', async () => {
    const slow =
      "import { writeFileSync } from 'node:fs'\nwriteFileSync('beats.log', '')\nawait new Promise((resolve) => setTimeout(resolve, 30_000))\n"
    const { code, err } = await repo()
      .write({ 'vitest.light.config.ts': slow })
      .stop('SIGTERM', ['--list'])
    expect(err).toContain('stopped by SIGTERM')
    expect(code).toBe(143)
  })

  test('ends the build and all that it started, and no test runs', async () => {
    const stopped = await repo().write({ 'build.js': BEATS }).stop('SIGINT', ['test/built.test.ts'])
    expect(stopped).toMatchObject({ code: 130, alive: false, ran: '' })
  })

  test('ends a script whose program passes over it, and lets the script clean up', async () => {
    const script =
      "trap 'echo cleaned up >> ran.log' EXIT\necho first\nnode lab/beats.mjs\necho went on >> ran.log\n"
    const stopped = await repo()
      .write({ 'lab/run.sh': script, 'lab/beats.mjs': BEATS })
      .stop('SIGINT', ['lab/run.sh'])
    expect(stopped).toMatchObject({ code: 130, alive: false, out: 'first\n', ran: 'cleaned up\n' })
  })

  test('gives what the run started time to clean up, also when the run itself has ended', async () => {
    const closes = `
import { appendFileSync } from 'node:fs'
process.on('SIGTERM', () => setTimeout(() => (appendFileSync('ran.log', 'closed\\n'), process.exit()), 200))
appendFileSync('beats.log', '')
setTimeout(() => {}, 30_000)
`
    const started = repo().write({
      'lab/run.sh': 'node lab/closes.mjs > /dev/null &\nwait\n',
      'lab/closes.mjs': closes,
    })
    expect(await started.stop('SIGHUP', ['lab/run.sh'])).toMatchObject({
      code: 129,
      ran: 'closed\n',
    })
  })

  test('reaches the run as SIGTERM, and a second one does not cut its cleanup of 6 seconds short', async () => {
    const cleans = `
import { appendFileSync } from 'node:fs'
const log = (text) => appendFileSync('ran.log', text + '\\n')
const clean = (signal) => (log(signal), setTimeout(() => (log('cleaned up'), process.exit()), 6_000))
for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, clean)
appendFileSync('beats.log', '')
setTimeout(() => {}, 30_000)
`
    const cleaning = repo().write({
      'lab/run.sh': 'exec node lab/cleans.mjs\n',
      'lab/cleans.mjs': cleans,
    })
    expect(await cleaning.stop('SIGINT', ['lab/run.sh'], { again: true })).toMatchObject({
      code: 130,
      ran: 'SIGTERM\ncleaned up\n',
    })
  })
})

describe.concurrent('a signal that also ends git, as Ctrl-C does', () => {
  const slowGit =
    '#!/bin/sh\nPATH="$' +
    '{PATH#*:}"\ncase "$*" in *"$SLOW"*) echo > beats.log; exec sleep 30 ;; esac\nexec git "$@"\n'

  test.each<[call: string, NodeJS.Signals, number, args: string[]]>([
    ['ls-files', 'SIGHUP', 129, ['--list']],
    ['merge-base', 'SIGINT', 130, ['--list']],
    ['merge-base', 'SIGTERM', 143, []],
    ['rev-parse --local-env-vars', 'SIGINT', 130, ['test/low.test.ts']],
  ])(
    'during git %s: %s is a stop with code %i, without a choice',
    async (call, signal, code, args) => {
      const slow = repo().write({
        'src/low.ts': 'export const low = 2\n',
        'node_modules/slow/git': slowGit,
      })
      chmodSync(join(slow.root, 'node_modules/slow/git'), 0o755)
      const env = {
        PATH: `${join(slow.root, 'node_modules/slow')}:${process.env.PATH}`,
        SLOW: call,
      }
      const stopped = await slow.stop(signal, args, { group: true, env })
      expect(stopped.err).toContain(
        `scripts/test: stopped by ${signal} before the end. To go on: ${['scripts/test', ...args].join(' ')}\n`,
      )
      expect(stopped).toMatchObject({ code, out: '', ran: '' })
    },
  )
})

describe.concurrent('the arguments', () => {
  test('a name that is not a test file is refused, and nothing runs', async () => {
    const changed = repo()
    const names: [string, string][] = [
      ['src/low.ts', 'src/low.ts is not a test file'],
      ['test/gone.test.ts', 'test/gone.test.ts is not a test file'],
      ['test', 'test is not a test file'],
      ['lab/inner.test.ts', 'lab/run.sh starts it'],
      ['lab/inner.sh', 'lab/run.sh starts it'],
      ['toString', 'toString is not a test file'],
    ]
    for (const [name, why] of names) {
      const { code, err, ran } = await changed.command(['test/low.test.ts', name])
      expect(err).toContain(why)
      expect([code, ran]).toEqual([2, []])
    }
  })

  test('wrong arguments are refused', async () => {
    const wrong = [
      ['--lists'],
      ['--base'],
      ['--suite', 'none'],
      ['--all', '--list'],
      ['--all', '--base', 'HEAD'],
      ['--list', 'test/low.test.ts'],
      ['--all', 'test/low.test.ts'],
      ['--suite', 'unit', 'test/low.test.ts'],
    ]
    const unchanged = repo()
    for (const args of wrong) {
      const { code, out, err, ran } = await unchanged.command(args)
      expect([args, code, out, ran]).toEqual([args, 2, '', []])
      expect(err).toContain('scripts/test: ')
    }
  })

  test('--help names the forms and every suite with what it needs', async () => {
    const { code, out } = await repo().command(['--help'])
    expect(code).toBe(0)
    for (const text of ['FILE...', '--list', '--all', '--base REF']) expect(out).toContain(text)
    for (const [name, needs] of [
      ['light', 'nothing'],
      ['unit', 'the unit services'],
      ['web', 'a browser'],
      ['lab', 'a lab'],
    ]) {
      expect(out).toMatch(new RegExp(`^ +${name} .*${needs}`, 'm'))
    }
  })
})

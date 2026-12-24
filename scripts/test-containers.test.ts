import { mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  config,
  everything,
  FILES,
  git,
  lines,
  logs,
  makeSmallRepository,
  type Repo,
  repo,
  UNIT,
  unknown,
} from './test-repo.ts'

makeSmallRepository()

const page = (file: string) => `
import { appendFileSync } from 'node:fs'
import { test } from '@playwright/test'
test('runs', () => appendFileSync('ran.log', '${file}\\n'))
`
const PAGES: Record<string, string> = {
  'pages/playwright.config.ts': `
import { defineConfig } from '@playwright/test'
if (!process.env.STACK) throw new Error('STACK is not set')
export default defineConfig({ testDir: './specs', testMatch: '*.page.ts', workers: 1, reporter: 'line' })
`,
  'pages/specs/home.page.ts': page('pages/specs/home.page.ts'),
  'pages/specs/my-home.page.ts': page('pages/specs/my-home.page.ts'),
  'pages/specs/list.page.ts': `import './helper.ts'${page('pages/specs/list.page.ts')}`,
  'pages/specs/helper.ts': "export const help = ''\n",
  'far/low.far.ts': logs('far/low.far.ts'),
  'far/vitest.config.ts': config('far/**/*.far.ts'),
  // It takes the place of a script that starts containers, runs the tests there and removes them.
  'tools/elsewhere.sh': `#!/bin/sh
echo "$1 $2 $RUN" >> ran.log
case $1 in
  pages) shift 2; STACK=up exec node node_modules/@playwright/test/cli.js test -c pages/playwright.config.ts "$@" ;;
  far) shift 2; exec node node_modules/vitest/vitest.mjs run -c far/vitest.config.ts "$@" ;;
esac
`,
}
const SUITES_ELSEWHERE = `
  {
    name: 'pages', config: 'pages/playwright.config.ts', files: ['pages/specs/*.page.ts'], afterMerge: true, needs: 'a tool',
    playwright: { STACK: 'listed' },
    requires: [{ check: 'test ! -e no-tool', missing: 'the tool: rm no-tool' }],
    containers: (run) => ({ start: ['sh', 'tools/elsewhere.sh', 'pages', run], env: { RUN: run }, remove: ['sh', 'tools/elsewhere.sh', 'remove', run] }),
  },
  {
    name: 'far', config: 'far/vitest.config.ts', files: ['far/*.far.ts'], needs: 'nothing',
    containers: (run) => ({ start: ['sh', 'tools/elsewhere.sh', 'far', run], remove: ['sh', 'tools/elsewhere.sh', 'remove', run] }),
  },
]
export const STARTED`

/** The small repository with a Playwright suite and a Vitest suite that run elsewhere. */
function elsewhere(files: Record<string, string> = {}): Repo {
  const tables = (FILES['scripts/test-suites.ts'] ?? '').replace(
    /\]\nexport const STARTED/,
    SUITES_ELSEWHERE,
  )
  const changed = repo().write({ ...PAGES, 'scripts/test-suites.ts': tables, ...files })
  mkdirSync(join(changed.root, 'node_modules/@playwright'))
  symlinkSync(
    realpathSync('node_modules/@playwright/test'),
    join(changed.root, 'node_modules/@playwright/test'),
  )
  return changed.asMain()
}

describe.concurrent('a suite that runs elsewhere, and one of Playwright', () => {
  const [HOME, LIST, MY_HOME] = ['home', 'list', 'my-home'].map(
    (name) => `pages/specs/${name}.page.ts`,
  ) as [string, string, string]

  test('is chosen by a changed spec, by what a spec imports and by its configuration', async () => {
    const pages = elsewhere()
    const chosen = async (file: string) => {
      const before = readFileSync(join(pages.root, file), 'utf8')
      const { out, err } = await pages.write({ [file]: `${before}// edited\n` }).list()
      git(pages.root, 'checkout', '-q', '.')
      expect(err).not.toContain('cannot be computed')
      return out
    }
    expect(await chosen(LIST)).toBe(lines([LIST, 'changed', LIST]))
    expect(await chosen('pages/specs/helper.ts')).toBe(
      lines([LIST, 'affected', 'pages/specs/helper.ts']),
    )
    const own = 'pages/playwright.config.ts'
    expect(await chosen(own)).toBe(
      lines([HOME, 'affected', own], [LIST, 'affected', own], [MY_HOME, 'affected', own]),
    )
  })

  test('with a chooser of its own takes the choice from that, and the other suites from the search', async () => {
    const chooser = `
    chosenBy: (file, tests) => {
      if (file === 'src/alone.ts') throw new Error('the map is broken')
      return file === 'pages/specs/helper.ts' ? [] : tests.filter((test) => test.includes('/home.'))
    },
    playwright: {`
    const pages = elsewhere()
    const tables = readFileSync(join(pages.root, 'scripts/test-suites.ts'), 'utf8')
    pages
      .write({ 'scripts/test-suites.ts': tables.replace('\n    playwright: {', chooser) })
      .asMain()
    const chosen = async (file: string) => {
      const answer = await pages.list()
      git(pages.root, 'checkout', '-q', '.')
      expect(answer.code, file).toBe(0)
      return answer
    }
    const edit = (file: string) => chosen(pages.write({ [file]: '// edited\n' }) && file)

    expect((await edit('src/low.ts')).out).toBe(
      lines(
        [HOME, 'affected', 'src/low.ts'],
        ['test/high.test.ts', 'affected', 'src/low.ts'],
        ['test/low.test.ts', 'affected', 'src/low.ts'],
      ),
    )
    const helper = await edit('pages/specs/helper.ts')
    expect(helper.out).toBe('')
    expect(helper.err).toContain('no test covers pages/specs/helper.ts')

    expect((await edit(LIST)).out).toBe(lines([HOME, 'affected', LIST], [LIST, 'changed', LIST]))
    expect((await edit('test/low.test.ts')).out).toBe(
      lines(['test/low.test.ts', 'changed', 'test/low.test.ts']),
    )
    expect((await chosen(pages.remove(LIST) && LIST)).out).toBe('')

    const broken = await edit('src/alone.ts')
    expect(broken.out).toBe(
      unknown('the choice for the suite pages failed: the map is broken', [
        HOME,
        LIST,
        MY_HOME,
        ...UNIT,
      ]),
    )
  })

  test('selects everything when the program that starts it changes', async () => {
    const pages = elsewhere().write({ 'tools/elsewhere.sh': '#!/bin/sh\n' })
    expect((await pages.list()).out).toBe(
      everything('tools/elsewhere.sh', [HOME, LIST, MY_HOME, ...UNIT]),
    )
  })

  test('gets only the chosen files, with one name for all that the run starts, and builds nothing here', async () => {
    const pages = elsewhere()
    const named = await pages.command([HOME, 'far/low.far.ts'])
    expect(named.ran).toEqual([
      expect.stringMatching(/^far \d+ $/),
      'far/low.far.ts',
      expect.stringMatching(/^pages (\d+) \1$/),
      HOME,
    ])
    expect(named.code).toBe(0)

    const all = await pages.command(['--all', '--suite', 'pages'])
    expect(all.ran).toEqual([expect.stringMatching(/^pages /), HOME, LIST, MY_HOME])
    expect(all.code).toBe(0)
  })

  test('a spec without a test is named and fails the command, and the spec beside it runs', async () => {
    const empty = 'pages/specs/empty.page.ts'
    const pages = elsewhere().write({ [empty]: "import '@playwright/test'\n" })
    for (const args of [
      [HOME, empty],
      ['--all', '--suite', 'pages'],
    ]) {
      const { code, err, ran } = await pages.command(args)
      expect(err).toContain(`Playwright finds no test in ${empty}`)
      expect(ran).toContain(HOME)
      expect(code).toBe(1)
    }
    expect(await pages.command([empty])).toMatchObject({ code: 1, ran: [] })
  })

  test('a spec that ends the process while it is loaded is named and fails the command', async () => {
    const exits = 'pages/specs/exits.page.ts'
    const pages = elsewhere().write({ [exits]: 'process.exit(0)\n' })
    const { code, err, ran } = await pages.command([HOME, exits])
    expect(err).toContain(
      `suite pages did not run, Playwright failed: it printed no list. Its files: ${HOME} ${exits}`,
    )
    expect([code, ran]).toEqual([1, []])
    expect((await pages.command([HOME])).code).toBe(0)
  })

  test('fails with the name of the suite when a test fails, when its program fails and when Playwright cannot list', async () => {
    const red = elsewhere({
      [HOME]:
        "import { expect, test } from '@playwright/test'\ntest('red', () => expect(1).toBe(2))\n",
    })
    const failed = await red.command([HOME, 'lab/run.sh'])
    expect(failed.err).toContain('suite pages failed')
    expect(failed.ran).toContain('lab/run.sh')
    expect(failed.code).toBe(1)

    const broken = elsewhere({
      'pages/playwright.config.ts': "throw new Error('broken on purpose')\n",
    })
    const unlisted = await broken.command([HOME, 'lab/run.sh'])
    expect(unlisted.err).toContain('suite pages did not run, Playwright failed: ')
    expect(unlisted.err).toContain('broken on purpose')
    expect(unlisted.ran).toEqual(['lab/run.sh'])
    expect(unlisted.code).toBe(1)
  })

  test('does not start when something that it requires is missing: the output names that, how to get it and the files, and the others run', async () => {
    const pages = elsewhere().write({ 'no-tool': '' })
    const { code, err, ran } = await pages.command([HOME, LIST, 'test/low.test.ts'])
    expect(err).toContain('suite pages did not run, it needs the tool: rm no-tool')
    expect(err).toContain(`Its files: ${HOME} ${LIST}`)
    expect(ran).toEqual(['test/low.test.ts'])
    expect(code).toBe(1)
  })

  test('does not wait for ever for an answer', async () => {
    const pages = elsewhere()
    const tables = readFileSync(join(pages.root, 'scripts/test-suites.ts'), 'utf8')
    pages.write({ 'scripts/test-suites.ts': tables.replace('test ! -e no-tool', 'sleep 40') })
    const { code, err, ran } = await pages.command([HOME])
    expect(err).toContain('no answer in 20 seconds')
    expect([code, ran]).toEqual([1, []])
  })
})

describe.concurrent('a signal to a suite that runs elsewhere', () => {
  const program = `#!/bin/sh
case $1 in
  pages) echo > beats.log; sleep 30 ;;
  remove) echo "removes $2 of $RUN" >> ran.log; sleep 2; echo removed >> ran.log; exit \${LEFT:-0} ;;
esac
`

  test.each<[string, NodeJS.Signals, number, { again?: boolean; closed?: boolean }]>([
    ['removes what the run left', 'SIGTERM', 143, {}],
    ['does so also when a second signal follows', 'SIGINT', 130, { again: true }],
    ['does so also after the terminal was closed', 'SIGHUP', 129, { closed: true }],
  ])('%s', async (_, signal, code, how) => {
    const pages = elsewhere({ 'tools/elsewhere.sh': program })
    const stopped = await pages.stop(signal, ['pages/specs/home.page.ts'], how)
    expect(stopped.ran).toMatch(/^removes (\d+) of \1\nremoved\n$/)
    expect(stopped.code).toBe(code)
    if (how.closed) return
    expect(stopped.err).toContain('removes the containers of this run, for up to 60 seconds')
    expect(stopped.err).toContain(`stopped by ${signal} before the end`)
  })

  test('says so when the removal fails', async () => {
    const pages = elsewhere({ 'tools/elsewhere.sh': program })
    const env = { LEFT: '3' }
    const stopped = await pages.stop('SIGTERM', ['pages/specs/home.page.ts'], { env })
    expect(stopped.err).toMatch(
      /remove \d+ failed \(exit code 3\), so containers of this run can be left/,
    )
    expect(stopped.code).toBe(143)
  })
})

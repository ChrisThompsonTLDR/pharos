import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs'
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
  Repo,
  repo,
  scratch,
  UNIT,
  unknown,
} from './test-repo.ts'

makeSmallRepository()

describe.concurrent('what a changed file selects', () => {
  test('a source file: the tests that import it, directly or not, committed or not', async () => {
    const uncommitted = repo().write({ 'src/low.ts': 'export const low = 1 // edited\n' })
    const committed = repo().write({ 'src/low.ts': 'export const low = 1 // edited\n' }).commit()
    for (const changed of [uncommitted, committed]) {
      const { code, out, ran } = await changed.list()
      expect(out).toBe(
        lines(
          ['test/high.test.ts', 'affected', 'src/low.ts'],
          ['test/low.test.ts', 'affected', 'src/low.ts'],
        ),
      )
      expect(code).toBe(0)
      expect(ran).toEqual([])
    }
  })

  test('a source file that only Vitest can trace, also beside others: the test that Vitest finds', async () => {
    const edits = {
      'src/hidden.ts': 'export const hidden = 2\n',
      'src/low.ts': 'export const low = 1 // edited\n',
      'src/alone.ts': '',
    }
    const { out, err } = await repo().write(edits).list()
    expect(out).toBe(
      lines(
        ['test/high.test.ts', 'affected', 'src/low.ts'],
        ['test/light/plain.test.ts', 'affected', 'src/hidden.ts'],
        ['test/low.test.ts', 'affected', 'src/low.ts'],
      ),
    )
    expect(err).toContain('no test covers src/alone.ts')
    expect(err).not.toContain('no test covers src/hidden.ts')
    expect(
      (
        await repo()
          .write({
            'src/half-hidden.ts': 'export const half = 2\n',
            'src/high.ts': edits['src/low.ts'].replace('low', 'high'),
          })
          .list()
      ).out,
    ).toBe(
      lines(
        ['test/high.test.ts', 'affected', 'src/high.ts'],
        ['test/light/plain.test.ts', 'affected', 'src/half-hidden.ts'],
        ['test/low.test.ts', 'affected', 'src/half-hidden.ts'],
      ),
    )
  })

  test('several files that reach the same test: that test once, with the first file by name', async () => {
    const { out } = await repo()
      .write({
        'src/low.ts': 'export const low = 1 // edited\n',
        'src/high.ts': `${FILES['src/high.ts']}\n`,
      })
      .list()
    expect(out).toBe(
      lines(
        ['test/high.test.ts', 'affected', 'src/high.ts'],
        ['test/low.test.ts', 'affected', 'src/low.ts'],
      ),
    )
  })

  // One question per file takes over six times as long, and --list has 10 seconds. Vitest calls resolveSnapshotPath for
  // each test file in each question, so the lines it writes to ran.log count the questions.
  test('many source files: with as few questions to Vitest as for one', async () => {
    const counts = `
import { appendFileSync } from 'node:fs'
const resolveSnapshotPath = (file, extension) => (appendFileSync('ran.log', 'asked about ' + file + '\\n'), file + extension)
export default { test: { include: ['test/**/*.test.ts'], resolveSnapshotPath } }
`
    const names = Array.from({ length: 12 }, (_, number) => `src/many/${number}.ts`)
    const imports = names.map((name) => `import '../${name}'`).join('\n')
    const edits = Object.fromEntries(names.map((name) => [name, 'export const edited = 1\n']))
    const many = repo()
      .write({
        ...edits,
        'vitest.config.ts': counts,
        'test/many.test.ts': logs('test/many.test.ts', imports),
      })
      .commit()
    git(many.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const [first = ''] = names
    const one = await many.write({ [first]: 'export const edited = 2\n' }).list()
    const all = await many
      .write(Object.fromEntries(names.map((name) => [name, 'export const edited = 2\n'])))
      .list()
    expect([one.out, all.out]).toEqual(
      Array(2).fill(lines(['test/many.test.ts', 'affected', first])),
    )
    expect(one.ran).toContain(`asked about ${join(many.root, 'test/many.test.ts')}`)
    expect(all.ran).toEqual(one.ran)
  })

  test('a source file behind a command that a test starts: that test', async () => {
    const { out } = await repo()
      .write({ 'src/behind-tool.ts': 'export const behind = 1 // edited\n' })
      .list()
    expect(out).toBe(lines(['test/reads.test.ts', 'affected', 'src/behind-tool.ts']))
  })

  test('a source file of the built application: the tests that use the build', async () => {
    const { out } = await repo().write({ 'src/app/main.ts': 'export const app = 2\n' }).list()
    expect(out).toBe(lines(['test/built.test.ts', 'affected', 'src/app/main.ts']))
  })

  test('a type does not count as a use', async () => {
    const { out, err } = await repo()
      .write({ 'src/shape.ts': 'export type Shape = { side: number }\nexport const shape = 2\n' })
      .list()
    expect(out).toBe('')
    expect(err).toContain('src/shape.ts')
  })

  test('a file that a file in a listed folder imports: not the test that lists the folder', async () => {
    const { out, err } = await repo()
      .write({
        'data/folder/helper.ts':
          "import { deep } from '../../src/deep.ts'\nexport const helper = deep\n",
        'src/deep.ts': 'export const deep = 1\n',
      })
      .list()
    expect(out).toBe(lines(['test/reads.test.ts', 'affected', 'data/folder/helper.ts']))
    expect(err).toContain('no test covers src/deep.ts')
  })

  test('a comment does not count as a use', async () => {
    const changed = repo()
      .write({
        'test/comments.test.ts': logs(
          'test/comments.test.ts',
          "/**\n * See 'docs/read.md'.\n */\n// and `data/note.txt`\nconst glob = 'data/*'",
        ),
      })
      .asMain()
    const edits = { 'docs/read.md': 'edited\n', 'data/note.txt': 'edited\n' }
    expect((await changed.write(edits).list()).out).toBe(
      lines(['test/reads.test.ts', 'affected', 'data/note.txt']),
    )
  })

  test('a file that a test names only as an example: not that test', async () => {
    const changed = repo()
      .write({
        'test/examples.test.ts': logs(
          'test/examples.test.ts',
          "const examples = ['src/low.ts', 'docs/read.md']",
        ),
      })
      .commit()
    git(changed.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    expect((await changed.write({ 'docs/read.md': 'edited\n' }).list()).out).toBe(
      lines(['test/reads.test.ts', 'affected', 'docs/read.md']),
    )
  })

  test('a file that a test reads by name, by folder or by a computed name: that test', async () => {
    for (const file of [
      'docs/read.md',
      'data/folder/any.json',
      'data/folder/new.json',
      'data/more/any.json',
      'data/parts/one.txt',
    ]) {
      expect(
        (
          await repo()
            .write({ [file]: 'edited\n' })
            .list()
        ).out,
      ).toBe(lines(['test/reads.test.ts', 'affected', file]))
    }
  })

  test('a file whose path a test makes of words, and a folder that it lists by one word: that test', async () => {
    const pieces = repo()
      .write({
        'data/pieces/one.txt': 'one\n',
        'data/pieces/two.txt': 'two\n',
        'logs/one.txt': 'one\n',
        'test/samples/one.txt': 'one\n',
        'test/pieces.test.ts': `
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
const root = join(import.meta.dirname, '..')
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8')
test('read', () => expect(read('data', 'pieces', 'one.txt')).toBe('one'))
test('read beside it', () => expect(readFileSync(join(import.meta.dirname, 'samples', 'one.txt'), 'utf8')).toBe('one'))
test('read from here', () => expect(readFileSync(join(import.meta.dirname, '..', 'data', 'note.txt'), 'utf8')).toBe('note'))
test('listed', () => expect(readdirSync(join(process.cwd(), 'logs'))).toEqual(['one.txt']))
`,
      })
      .asMain()
    const why = async (file: string) => {
      const { out } = await pieces.write({ [file]: 'edited\n' }).list()
      git(pieces.root, 'checkout', '-q', '.')
      return out
    }
    for (const file of ['data/pieces/one.txt', 'test/samples/one.txt', 'logs/one.txt'])
      expect(await why(file)).toBe(lines(['test/pieces.test.ts', 'affected', file]))
    expect(await why('data/note.txt')).toBe(
      lines(
        ['test/pieces.test.ts', 'affected', 'data/note.txt'],
        ['test/reads.test.ts', 'affected', 'data/note.txt'],
      ),
    )
    expect(await why('data/pieces/two.txt')).toContain('\teverything\tdata/pieces/two.txt\n')
  })

  test('a file behind a script whose imports leave out the ending or name a folder: the test that starts the script', async () => {
    const areas = repo()
      .write({
        'src/area/index.ts': "export { deep } from '../deep'\n",
        'src/deep.ts': 'export const deep = 1\n',
        'tools/area.ts': "import { deep } from '../src/area'\nconsole.log(deep)\n",
        'test/area.test.ts': logs('test/area.test.ts', "export const tool = 'tools/area.ts'"),
      })
      .asMain()
    expect((await areas.write({ 'src/deep.ts': 'export const deep = 2\n' }).list()).out).toBe(
      lines(['test/area.test.ts', 'affected', 'src/deep.ts']),
    )
  })

  test('a test file: itself, and the tests that use it', async () => {
    const used = repo()
      .write({ 'test/second.test.ts': logs('test/second.test.ts', "import './low.test.ts'") })
      .commit()
    git(used.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    used.write({
      'test/low.test.ts': logs('test/low.test.ts'),
      'test/new.test.ts': logs('test/new.test.ts'),
    })
    expect((await used.list()).out).toBe(
      lines(
        ['test/low.test.ts', 'changed', 'test/low.test.ts'],
        ['test/new.test.ts', 'changed', 'test/new.test.ts'],
        ['test/second.test.ts', 'affected', 'test/low.test.ts'],
      ),
    )
  })

  test('a document that the list names: nothing, and the output says that the choice is empty', async () => {
    const { code, out, err, ran } = await repo()
      .write({ 'README.md': '# Edited\n', 'docs/new.md': '# New\n' })
      .command([])
    expect(out).toBe('')
    expect(err).toContain('0 of 6 test files')
    expect(code).toBe(0)
    expect(ran).toEqual([])
  })

  test('a source file that the list says has no test: nothing', async () => {
    expect(
      await repo().write({ 'tools/by-hand.ts': 'console.log(2)\n' }).command([]),
    ).toMatchObject({ code: 0, out: '', ran: [] })
  })

  test('a lockfile, an SQL file, a file of an unknown kind, the command and its list: everything', async () => {
    const own = [
      'scripts/test',
      'scripts/test-command.ts',
      'scripts/test-names.ts',
      'scripts/test-process.ts',
      'scripts/test-suites.ts',
    ]
    for (const file of [
      'package-lock.json',
      'data/table.sql',
      'src/new.sh',
      'data/parts/two.txt',
      ...own,
    ]) {
      const changed = repo()
      const before = existsSync(join(changed.root, file))
        ? readFileSync(join(changed.root, file), 'utf8')
        : ''
      expect((await changed.write({ [file]: `${before}\n` }).list()).out).toBe(everything(file))
    }
    const several = {
      'src/low.ts': 'export const low = 1 // edited\n',
      'src/new.sh': 'true\n',
      'package-lock.json': '{}\n\n',
    }
    expect((await repo().write(several).list()).out).toBe(everything('package-lock.json'))
  })

  test('a configuration: the tests of its suite', async () => {
    const { out } = await repo()
      .write({ 'vitest.light.config.ts': `${config('test/light/**/*.test.ts')}\n` })
      .list()
    expect(out).toBe(lines(['test/light/plain.test.ts', 'affected', 'vitest.light.config.ts']))
  })

  test('a deleted file: what it would select, and a deleted test: nothing', async () => {
    expect((await repo().remove('src/low.ts').list()).out).toBe(
      lines(
        ['test/high.test.ts', 'affected', 'src/low.ts'],
        ['test/low.test.ts', 'affected', 'src/low.ts'],
      ),
    )
    expect((await repo().remove('tools/print.ts').list()).out).toBe(
      lines(['test/reads.test.ts', 'affected', 'tools/print.ts']),
    )
    expect(await repo().remove('test/low.test.ts').command([])).toMatchObject({
      code: 0,
      out: '',
      ran: [],
    })
  })

  test('a deleted file that its user no longer names: what it selected before', async () => {
    const changed = repo().remove('data/note.txt')
    const before = readFileSync(join(changed.root, 'test/reads.test.ts'), 'utf8')
    changed.write({ 'test/reads.test.ts': before.replace("readFileSync('data/note.txt')", "''") })
    expect((await changed.list()).out).toBe(
      lines(['test/reads.test.ts', 'changed', 'test/reads.test.ts']),
    )
  })

  test('a renamed file: what its old name and its new name select', async () => {
    const changed = repo()
    git(changed.root, 'mv', 'data/parts/one.txt', 'src/app/one.txt')
    expect((await changed.list()).out).toBe(
      lines(
        ['test/built.test.ts', 'affected', 'src/app/one.txt'],
        ['test/reads.test.ts', 'affected', 'data/parts/one.txt'],
      ),
    )
  })

  test('the same as in a fresh clone, also after --list saw a test before the module that it imports', async () => {
    const changed = repo().write({
      'test/new.test.ts': logs('test/new.test.ts', "import '../src/new.ts'"),
    })
    expect((await changed.list()).out).toBe(
      lines(['test/new.test.ts', 'changed', 'test/new.test.ts']),
    )
    changed.write({ 'src/new.ts': 'export const made = 1\n' }).commit()
    git(changed.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const { out, err } = await changed.write({ 'src/alone.ts': 'export const alone = 2\n' }).list()
    expect(out).toBe('')
    expect(err).toContain('no test covers src/alone.ts')
  })

  test('a submodule, also where git is told to ignore it', async () => {
    const changed = repo()
    const child = scratch('child')
    cpSync(join(changed.root, 'data'), child, { recursive: true })
    git(child, 'init', '-q', '-b', 'main')
    new Repo(child).commit()
    git(
      changed.root,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      '--quiet',
      'add',
      child,
      'vendor',
    )
    changed.commit()
    git(changed.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    git(changed.root, 'config', 'diff.ignoreSubmodules', 'all')
    expect((await changed.list()).out).toBe('')
    new Repo(join(changed.root, 'vendor')).write({ 'x.txt': 'x\n' }).commit()
    expect((await changed.list()).out).toBe(everything('vendor'))
  })
})

describe.concurrent('the base of the comparison', () => {
  const edit = { 'src/low.ts': 'export const low = 1 // edited\n' }
  const low = lines(
    ['test/high.test.ts', 'affected', 'src/low.ts'],
    ['test/low.test.ts', 'affected', 'src/low.ts'],
  )

  test('is where the branch left origin/main, not the tip of origin/main', async () => {
    const changed = repo().write(edit).commit()
    const branch = git(changed.root, 'rev-parse', 'HEAD')
    git(changed.root, 'checkout', '-q', '--detach', 'HEAD^')
    changed.write({ 'package-lock.json': '{"moved":1}\n' }).commit()
    git(changed.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    git(changed.root, 'checkout', '-q', branch)
    expect((await changed.list()).out).toBe(low)
  })

  test('is the remote branch, also where a local branch is named origin/main', async () => {
    const changed = repo().write(edit).commit()
    git(changed.root, 'branch', 'origin/main', 'HEAD')
    expect((await changed.list()).out).toBe(low)
  })

  test('is the commit that --base names, as for one merge on main', async () => {
    const changed = repo()
      .write({ 'package-lock.json': '{"first":1}\n' })
      .commit()
      .write(edit)
      .commit()
    expect((await changed.list('--base', 'HEAD^')).out).toBe(low)
    expect((await changed.list('--base=HEAD')).out).toBe('')
  })

  test('leaves ignored files out, and takes untracked ones', async () => {
    expect((await repo().write({ 'ignored.txt': 'x' }).list()).out).toBe('')
    expect((await repo().write({ 'other.txt': 'x' }).list()).out).toBe(everything('other.txt'))
  })
})

describe.concurrent('a choice that cannot be computed is everything, with the reason', () => {
  test('an unknown commit, an empty name, no common commit', async () => {
    const changed = repo()
    git(
      changed.root,
      'branch',
      'island',
      git(changed.root, 'commit-tree', '-m', 'island', 'HEAD^{tree}'),
    )
    const answers: [string, string][] = [
      ['nowhere', 'no commit named nowhere'],
      ['', 'no commit named '],
      ['--all', 'no commit named --all'],
      ['island', 'no common commit of island and HEAD'],
    ]
    for (const [base, why] of answers) {
      const { code, out, err } = await changed.list(`--base=${base}`)
      expect(out).toBe(unknown(why))
      expect(err).toContain(why)
      expect(code).toBe(0)
    }
  })

  test('Vitest fails, or is not installed', async () => {
    const broken = repo().write({
      'vitest.light.config.ts': "throw new Error('broken on purpose')\n",
    })
    expect((await broken.list()).out).toBe(unknown('Vitest failed: broken on purpose'))
    const missing = repo().write({ 'src/low.ts': 'export const low = 2\n' })
    rmSync(join(missing.root, 'node_modules'), { recursive: true })
    const { code, out } = await missing.list()
    expect(out).toMatch(
      /^test\/built\.test\.ts\tunknown\tVitest failed: Cannot find package 'vitest'/,
    )
    expect(out.split('\n').filter(Boolean)).toHaveLength(UNIT.length)
    expect(code).toBe(0)
  })
})

describe.concurrent('--suite', () => {
  test('limits the choice to one suite, and each suite has its own rule', async () => {
    const changed = repo().write({
      'src/app/main.ts': 'export const app = 2\n',
      'lab/new.conf': 'x\n',
    })
    expect((await changed.list('--suite', 'web')).out).toBe(
      lines(['test/web/page.e2e.ts', 'affected', 'src/app/main.ts']),
    )
    expect((await changed.list('--suite', 'lab')).out).toBe(
      lines(['lab/run.sh', 'affected', 'lab/new.conf']),
    )
    expect((await changed.list('--suite', 'light')).out).toBe('')
    expect((await repo().write({ 'other.txt': 'x' }).list('--suite', 'web')).out).toBe(
      everything('other.txt', ['test/web/page.e2e.ts']),
    )
  })

  test('limits a run to one suite, also for a file that another suite has too', async () => {
    const changed = repo()
      .write({
        'vitest.light.config.ts': config('test/light/**/*.test.ts').replace(
          '{ include',
          "{ env: { ONLY: 'light' }, include",
        ),
      })
      .commit()
    git(changed.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    changed.write({ 'test/light/plain.test.ts': logs("' + process.env.ONLY + '") })
    expect((await changed.command(['--suite', 'unit'])).ran).toEqual(['undefined'])
    expect((await changed.command(['--suite', 'light'])).ran).toEqual(['light'])
  })

  test('without it, the choice covers the suites that run after a merge and names the others', async () => {
    const { code, out, err } = await repo()
      .write({ 'src/app/main.ts': 'export const app = 2\n', 'lab/new.conf': 'x\n' })
      .list()
    expect(out).toBe(lines(['test/built.test.ts', 'affected', 'src/app/main.ts']))
    expect(err).toContain('lab/new.conf is reached only by the suite lab')
    expect(err).not.toContain('src/app/main.ts is reached only')
    expect(err).toMatch(/not in this choice: .*web \(1 of 1\).*lab \(1 of 1\)/)
    expect(code).toBe(0)
  })

  test('a script that a test starts selects the test that starts it', async () => {
    for (const file of ['lab/inner.sh', 'lab/inner.test.ts']) {
      expect(
        (
          await repo()
            .write({ [file]: '// edited\n' })
            .list('--suite', 'lab')
        ).out,
      ).toBe(lines(['lab/run.sh', 'affected', file]))
    }
  })
})

describe.concurrent('a changed source file that no test covers', () => {
  const edit = { 'src/alone.ts': 'export const alone = 2\n' }

  test('is named, and fails the command after the chosen tests ran', async () => {
    const { code, err, ran } = await repo()
      .write({ ...edit, 'src/low.ts': 'export const low = 1 // edited\n' })
      .command([])
    expect(err).toMatch(/no test covers src\/alone\.ts.*a row in .*scripts\/test-suites\.ts/)
    expect(code).toBe(1)
    expect(ran).toEqual(['test/high.test.ts', 'test/low.test.ts'])
  })

  test('fails the command also where nothing was chosen, but not --list', async () => {
    const changed = repo().write(edit)
    expect((await changed.command([])).code).toBe(1)
    expect(await changed.list()).toMatchObject({
      code: 0,
      out: '',
      err: expect.stringContaining('src/alone.ts'),
    })
  })

  test('fails the command also where another one after it is deleted', async () => {
    const { code, err } = await repo()
      .write({ 'src/a-new.ts': 'export const made = 1\n' })
      .remove('src/alone.ts')
      .command([])
    expect(err).toContain('no test covers src/a-new.ts')
    expect(err).toContain('no test covered src/alone.ts')
    expect(code).toBe(1)
  })

  test('does not fail the command where everything runs or where it is deleted', async () => {
    const all = await repo()
      .write({ ...edit, 'package-lock.json': '{"a":1}\n' })
      .list()
    expect(all.err).not.toContain('src/alone.ts')
    const { code, err } = await repo().remove('src/alone.ts').command([])
    expect(err).toContain('src/alone.ts')
    expect(code).toBe(0)
  })
})

describe.concurrent('the printed choice', () => {
  test('sorts by code point, writes a tab as \\t and counts on stderr', async () => {
    const odd = [
      'test/Z.test.ts',
      'test/a\tb.test.ts',
      'test/\u{ff5e}.test.ts',
      'test/\u{1f600}.test.ts',
    ]
    const { out, err } = await repo()
      .write(Object.fromEntries(odd.map((name) => [name, logs('odd')])))
      .list()
    const printed = odd.map((name) => name.replace('\t', '\\t'))
    expect(out).toBe(
      lines(...printed.map((name): [string, string, string] => [name, 'changed', name])),
    )
    expect(err).toContain('4 of 10 test files')
  })

  test('is all of stdout, also where a configuration prints something', async () => {
    const noisy = repo().write({
      'vitest.light.config.ts': `console.log('noise')\n${config('test/light/**/*.test.ts')}`,
    })
    expect((await noisy.list()).out).toBe(
      lines(['test/light/plain.test.ts', 'affected', 'vitest.light.config.ts']),
    )
  })
})

describe.concurrent('the list itself', () => {
  test('a rule whose tests do not exist stops every form that chooses, with its text', async () => {
    const suites = String(FILES['scripts/test-suites.ts']).replace(
      "tests: ['lab/run.sh']",
      "tests: ['lab/gone.sh']",
    )
    const changed = repo().write({ 'scripts/test-suites.ts': suites })
    for (const args of [['--list'], [], ['--list', '--suite', 'unit']]) {
      const { code, out, err, ran } = await changed.command(args)
      expect([code, out, ran]).toEqual([1, '', []])
      expect(err).toContain('lab/gone.sh')
      expect(err).toContain('the lab')
    }
  })
})

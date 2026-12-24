import { execFileSync, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { loadMap, matches, select, specFilesOnDisk } from './select-tests.ts'

const root = join(import.meta.dirname, '..')
const map = loadMap()
const specFiles = specFilesOnDisk()
const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter((path) => path !== '' && existsSync(join(root, path)))
const pr = (...changed: string[]) => select('pull_request', changed, map, specFiles)

const screenSpecs = Object.values(map.screens).flatMap((screen) => screen.specs)
const screenPaths = Object.values(map.screens).flatMap((screen) => screen.paths)

describe('the map covers every spec file and names only things that exist', () => {
  it('names every spec file under tests/e2e once: for a screen, always run, for shared code only, or for every screen', () => {
    const named = [...screenSpecs, ...map.alwaysRun, ...map.sharedOnly, ...map.everyScreen]
    expect([...named].sort()).toEqual(specFiles)
  })

  it('lists every directory under src, or sits under a listed one', () => {
    const listed = [...screenPaths, ...map.shared]
    const directories = new Set(
      tracked
        .filter((path) => path.startsWith('src/'))
        .flatMap((path) => {
          const parts = path.split('/').slice(0, -1)
          return parts.map((_, index) => parts.slice(0, index + 1).join('/'))
        }),
    )
    for (const directory of directories) {
      const covered = listed.some(
        (pattern) => matches(pattern, directory) || pattern.startsWith(`${directory}/`),
      )
      expect(covered, `${directory} is in neither the screens nor the shared list`).toBe(true)
    }
  })

  it('has no screen file that another screen or shared code imports', () => {
    // The route tree is generated and imports every route; a route file selects its own screen.
    const exempt = new Set(['src/routeTree.gen.ts', 'src/router.tsx'])
    const sources = tracked.filter((path) => /^src\/.+\.tsx?$/.test(path) && !/\.test\./.test(path))
    const set = new Set(sources)
    const screenOf = (path: string) =>
      Object.entries(map.screens).find(([, screen]) =>
        screen.paths.some((pattern) => matches(pattern, path)),
      )?.[0]
    const problems: string[] = []
    for (const file of sources) {
      if (exempt.has(file)) continue
      const text = readFileSync(join(root, file), 'utf8')
      for (const match of text.matchAll(/(?:from|import\()\s*'(\.[^']*)'/g)) {
        const base = normalize(join(dirname(file), match[1] as string))
        const target = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find(
          (candidate) => set.has(candidate),
        )
        if (target === undefined) continue
        const imported = screenOf(target)
        const importer = screenOf(file)
        if (imported !== undefined && imported !== importer) {
          problems.push(
            `${file} (${importer ?? 'shared'}) imports ${target} (${imported}): a change there reaches ${importer ?? 'every screen'}, which the ${imported} entry does not select`,
          )
        }
      }
    }
    expect(problems).toEqual([])
  })
})

describe('the selector over a diff', () => {
  it('selects nothing for a diff of documents only, except the documents the store tests read', () => {
    const none = pr('docs/operations.md', 'README.md', 'GLOSSARY.md', 'tests/README.md')
    expect([none.harness, none.store, none.shell, none.specs]).toEqual(['none', 'none', 'none', []])
    const store = pr('docs/database-roles.md', 'README.md')
    expect([store.harness, store.store, store.shell]).toEqual(['none', 'all', 'none'])
  })

  it.each([
    'tests/shell/contrast.test.ts',
    '.gitea/workflows/shell.yml',
    'scripts/check-contrast.ts',
    'scripts/run-shell-browser-tests.sh',
  ])('selects only the shell job for %s, alone or beside a document', (path) => {
    for (const changed of [[path], ['docs/operations.md', path]]) {
      const picked = pr(...changed)
      expect([picked.harness, picked.store, picked.shell]).toEqual(['none', 'none', 'all'])
      expect(picked.specs).toEqual([])
    }
    expect(pr(path, 'docs/index-recipes.md').store).toBe('all')
  })

  it('selects the specs of one mapped screen, with the always-run and the every-screen specs', () => {
    const picked = pr('src/components/queues/QueueTable.tsx')
    expect(picked.harness).toBe('list')
    expect(picked.specs).toEqual(
      [...map.alwaysRun, ...map.everyScreen, 'queues.supported.spec.ts'].sort(),
    )
    expect(picked.reasons).toEqual(['src/components/queues/QueueTable.tsx: the queues screen'])
  })

  it('joins the specs of two screens and of a spec file that changed', () => {
    const picked = pr(
      'src/routes/audit-log.tsx',
      'src/routes/schedules.tsx',
      'tests/e2e/overview.supported.spec.ts',
    )
    expect(picked.specs).toEqual(
      expect.arrayContaining([
        'audit-log.auth.spec.ts',
        'schedules.supported.spec.ts',
        'schedule-actions.supported.spec.ts',
        'overview.supported.spec.ts',
      ]),
    )
    expect(picked.specs).not.toContain('queues.supported.spec.ts')
  })

  it.each(['scripts/check.ts', 'docs/operations.md', 'docs/index-recipes.md'])(
    'adds nothing for %s beside a mapped screen',
    (path) => {
      const screen = 'src/components/queues/QueueTable.tsx'
      const { specs, reasons } = pr(screen)
      for (const changed of [
        [screen, path],
        [path, screen],
      ]) {
        expect(pr(...changed)).toMatchObject({
          harness: 'list',
          store: 'all',
          shell: 'all',
          specs,
          reasons,
        })
      }
    },
  )

  it('selects a changed spec file even when no screen names it', () => {
    expect(pr('tests/e2e/users.auth.spec.ts').specs).toContain('users.auth.spec.ts')
  })

  it.each([
    'src/components/shell/Header.tsx',
    'src/server/dbos/read.ts',
    'src/workflows/client.ts',
    'migrations/20260101000000_x.sql',
    'package.json',
    'package-lock.json',
    'Dockerfile',
    '.dockerignore',
    'vite.config.ts',
    'tsconfig.json',
    '.gitea/workflows/harness.yml',
    '.gitea/workflows/store.yml',
    'scripts/select-tests.ts',
    'scripts/test-map.json',
    'scripts/a-new-script.sh',
    'tests/harness/cli.ts',
    'tests/playwright.config.ts',
    'tests/e2e/spec-set.ts',
    'src/brand-new-directory/file.ts',
    'a-file-the-map-does-not-name.txt',
  ])(
    'selects everything when %s changes, even beside a mapped screen or files that reach nothing',
    (path) => {
      for (const changed of [
        [path],
        ['src/components/queues/QueueTable.tsx', path],
        ['scripts/check.ts', 'docs/operations.md', path],
      ]) {
        const picked = pr(...changed)
        expect([picked.harness, picked.store, picked.shell]).toEqual(['all', 'all', 'all'])
        expect(picked.specs).toEqual(specFiles)
      }
    },
  )

  it('says for each job in one sentence why it runs or does not run', () => {
    const app = 'runs, because of src/router.tsx'
    expect(pr('scripts/check.ts', 'src/router.tsx', 'package.json').sentences).toEqual({
      harness: app,
      store: app,
      shell: 'runs, because of scripts/check.ts',
    })
    expect(pr('scripts/check.ts', 'docs/index-recipes.md').sentences).toEqual({
      harness: 'does not run: none of the 2 changed files can reach the app',
      store: 'runs, because of docs/index-recipes.md',
      shell: 'runs, because of scripts/check.ts',
    })
    const main = 'runs, because a push to main runs every job'
    expect(select('push', [], map, specFiles).sentences).toEqual({
      harness: main,
      store: main,
      shell: main,
    })
  })

  it('selects everything on a push to main, whatever the diff says', () => {
    for (const changed of [[], ['docs/operations.md'], ['src/components/queues/QueueTable.tsx']]) {
      const picked = select('push', changed, map, specFiles)
      expect([picked.harness, picked.store, picked.shell]).toEqual(['all', 'all', 'all'])
      expect(picked.specs).toEqual(specFiles)
    }
  })

  it('fails on an empty diff and on an event it does not know, never running nothing', () => {
    expect(() => pr()).toThrow('refusing to run nothing')
    expect(() => select('workflow_dispatch', ['docs/a.md'], map, specFiles)).toThrow('neither')
  })
})

describe('the script on a checkout', () => {
  const top = mkdtempSync(join(tmpdir(), 'select-tests-'))
  const output = join(top, 'output')
  const summary = join(top, 'summary')
  afterAll(() => rmSync(top, { recursive: true, force: true }))

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim()

  function commit(root: string, ...files: string[]) {
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      appendFileSync(join(root, file), `a line of ${file}\n`)
    }
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'x')
  }

  // What the changes job has: the branch `change`, and main as refs/remotes/origin/main.
  function branch(): string {
    const root = mkdtempSync(join(top, 'checkout-'))
    git(root, 'init', '-q', '-b', 'main')
    commit(root, 'src/app.ts', 'README.md')
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    git(root, 'checkout', '-qb', 'change')
    return root
  }

  function run(cwd: string, env: Record<string, string> = {}) {
    for (const file of [output, summary]) writeFileSync(file, '')
    const { status, stdout } = spawnSync('node', [join(root, 'scripts/select-tests.ts')], {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        EVENT_NAME: 'pull_request',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        ...env,
      },
    })
    return { status, lines: stdout.trimEnd().split('\n'), output: readFileSync(output, 'utf8') }
  }

  it('ends with the sentence, shows it on the page of the run and hands the answer to the jobs', () => {
    const root = branch()
    commit(root, 'docs/\u00fcbersicht.md')
    commit(root, 'README.md')
    const result = run(root)
    expect(result.lines.at(-1)).toBe('does not run: none of the 2 changed files can reach the app')
    expect(readFileSync(summary, 'utf8')).toBe(
      'does not run: none of the 2 changed files can reach the app\n',
    )
    expect(result.output).toBe('harness=none\nstore=none\nshell=none\nspecs=\n')
  })

  it('gives each job its own line when the answers differ', () => {
    const root = branch()
    commit(root, 'scripts/check.ts')
    const lines = [
      'harness: does not run: none of the 1 changed files can reach the app',
      'store: does not run: none of the 1 changed files can reach the app',
      'shell: runs, because of scripts/check.ts',
    ]
    expect(run(root).lines.slice(-3)).toEqual(lines)
    expect(readFileSync(summary, 'utf8')).toBe(`${lines.join('\n\n')}\n`)
  })

  it('counts the old name of a renamed file', () => {
    const root = branch()
    mkdirSync(join(root, 'docs'))
    git(root, 'mv', 'src/app.ts', 'docs/app.md')
    commit(root)
    expect(run(root).lines.at(-1)).toBe('runs, because of src/app.ts')
  })

  it('counts nothing that main did since the branch began', () => {
    const root = branch()
    commit(root, 'docs/a.md')
    git(root, 'checkout', '-q', 'main')
    commit(root, 'src/app.ts')
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    git(root, 'checkout', '-q', 'change')
    expect(run(root).output).toMatch(/^harness=none$/m)
  })

  it('compares with the branch main, not with the base of the pull request or a tag', () => {
    const root = branch()
    commit(root, 'src/app.ts')
    git(root, 'update-ref', 'refs/remotes/origin/spec', 'HEAD')
    git(root, 'tag', 'origin/main')
    commit(root, 'docs/a.md')
    expect(run(root, { BASE_REF: 'spec', GITHUB_BASE_REF: 'spec' }).lines.at(-1)).toBe(
      'runs, because of src/app.ts',
    )
  })

  it.each<[string, (root: string) => void, Record<string, string>]>([
    [
      'origin/main is missing',
      (root) => git(root, 'update-ref', '-d', 'refs/remotes/origin/main'),
      {},
    ],
    [
      'the branch and main have no common commit',
      (root) => {
        const other = git(root, 'commit-tree', '-m', 'x', 'HEAD^{tree}')
        git(root, 'update-ref', 'refs/remotes/origin/main', other)
      },
      {},
    ],
    ['nothing changed', (root) => git(root, 'reset', '-q', '--hard', 'origin/main'), {}],
    ['git cannot read the checkout', () => {}, { GIT_DIR: '/nowhere' }],
    ['the event is unknown', () => {}, { EVENT_NAME: 'workflow_dispatch' }],
    ['the event is not given', () => {}, { EVENT_NAME: '' }],
  ])('fails and answers nothing when %s', (_, before, env) => {
    const root = branch()
    commit(root, 'docs/a.md')
    before(root)
    const result = run(root, env)
    expect(result.status).toBe(1)
    expect(result.output).toBe('')
  })

  it('selects everything for a push, also without the files of the runner', () => {
    const push = { EVENT_NAME: 'push' }
    expect(run(top, push).output).toMatch(/^harness=all\nstore=all\nshell=all\n/)
    const byHand = run(top, { ...push, GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' })
    expect(byHand.status).toBe(0)
    expect(byHand.lines.at(-1)).toBe('runs, because a push to main runs every job')
  })
})

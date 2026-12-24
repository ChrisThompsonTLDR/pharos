import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { afterAll, beforeAll, vi } from 'vitest'

// The command is tested through its own command line, in a small repository with tables of its own.
// A test there writes its file's name to ran.log, so the log says what really ran.
export const logs = (file: string, more = '') => `
import { appendFileSync } from 'node:fs'
import { expect, test } from 'vitest'
${more}
test('runs', () => appendFileSync('ran.log', '${file}\\n'))
`
export const config = (include: string) =>
  `export default { test: { include: ['${include}'], fileParallelism: false, isolate: false } }\n`

export const FILES: Record<string, string> = {
  '.gitignore': 'node_modules\n.output\nran.log\nbeats.log\nignored.txt\n',
  'package.json': JSON.stringify({
    name: 'small',
    type: 'module',
    scripts: { build: 'node build.js' },
  }),
  'package-lock.json': '{}\n',
  'README.md': '# Small\n',
  'docs/read.md': '# Read by a test\n',
  'vitest.config.ts': config('test/**/*.test.ts'),
  'vitest.light.config.ts': config('test/light/**/*.test.ts'),
  'vitest.web.config.ts': config('test/web/**/*.e2e.ts'),
  'build.js': `
import { appendFileSync, cpSync } from 'node:fs'
if (process.env.BREAK_BUILD) process.exit(1)
cpSync('src/app', '.output', { recursive: true })
appendFileSync('ran.log', 'build ' + process.env.NODE_ENV + '\\n')
`,
  'src/low.ts': 'export const low = 1\n',
  'src/high.ts': "import { low } from './low.ts'\nexport const high = low + 1\n",
  'src/alone.ts': 'export const alone = 1\n',
  'src/hidden.ts': 'export const hidden = 1\n',
  'src/half-hidden.ts': 'export const half = 1\n',
  'src/app/main.ts': 'export const app = 1\n',
  'src/shape.ts': 'export type Shape = { side: number }\nexport const shape = 1\n',
  'src/uses-shape.ts':
    "import type { Shape } from './shape.ts'\nexport const square: Shape = { side: 1 }\n",
  'src/behind-tool.ts': 'export const behind = 1\n',
  'tools/print.ts': "import { behind } from '../src/behind-tool.ts'\nconsole.log(String(behind))\n",
  'tools/by-hand.ts': 'console.log(1)\n',
  'data/table.sql': 'select 1;\n',
  'data/folder/any.json': '{}\n',
  'data/more/any.json': '{}\n',
  'data/note.txt': 'note\n',
  'data/parts/one.txt': 'one\n',
  'data/parts/two.txt': 'two\n',
  'lab/run.sh':
    '#!/usr/bin/env bash\nset -e\nbash "$(dirname "$0")/inner.sh"\necho lab/run.sh >> ran.log\necho "1 check passed"\n',
  'lab/inner.sh': 'true\n',
  'lab/inner.test.ts': logs('lab/inner.test.ts'),
  'test/low.test.ts': logs(
    'test/low.test.ts',
    "import '../src/half-hidden.ts'\nimport { low } from '../src/low.ts'\ntest('low', () => expect(low).toBe(1))",
  ),
  'test/high.test.ts': logs(
    'test/high.test.ts',
    "import { high } from '../src/high.ts'\ntest('high', () => expect(high).toBe(2))",
  ),
  'test/shape.test.ts': logs(
    'test/shape.test.ts',
    "import { square } from '../src/uses-shape.ts'\nconst notFolders = ['.', '..', 'a/..', '/', 'src', 'test']\ntest('side', () => expect(square.side).toBe(1))",
  ),
  'test/built.test.ts': logs(
    'test/built.test.ts',
    "import { readFileSync } from 'node:fs'\ntest('app', () => expect(readFileSync('.output/main.ts', 'utf8')).toContain('app'))",
  ),
  'test/reads.test.ts': logs(
    'test/reads.test.ts',
    `import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
export type Part = { name: string }
const part = (name) => readFileSync(\`data/parts/\${name}.txt\`, 'utf8')
test('started', () => expect(execFileSync('node', ['tools/print.ts'], { encoding: 'utf8' })).toBe('1\\n'))
test('read', () => expect(readFileSync('docs/read.md', 'utf8') + readFileSync('data/note.txt') + part('one')).toContain('one'))
// the files come from here
test('listed', () => expect(readdirSync('data/folder').length + readdirSync('data/more/').length).toBe(2))`,
  ),
  'test/light/plain.test.ts': logs(
    'test/light/plain.test.ts',
    "import '../../src/hidden'\nimport '../../src/half-hidden'",
  ),
  'test/web/server.ts': "export const page = '.output/main.ts'\n",
  'test/web/page.e2e.ts': logs(
    'test/web/page.e2e.ts',
    "import { readFileSync } from 'node:fs'\nimport { page } from './server.ts'\ntest('app', () => expect(readFileSync(page, 'utf8')).toContain('app'))",
  ),
  'scripts/test-suites.ts': `
export const SUITES = [
  { name: 'light', config: 'vitest.light.config.ts', files: ['test/light/**/*.test.ts'], needs: 'nothing' },
  { name: 'unit', config: 'vitest.config.ts', files: ['test/**/*.test.ts'], afterMerge: true, needs: 'the unit services' },
  { name: 'web', config: 'vitest.web.config.ts', files: ['test/web/**/*.e2e.ts'], needs: 'a browser' },
  { name: 'lab', files: ['lab/run.sh'], needs: 'a lab' },
]
export const STARTED = { 'lab/inner.sh': 'lab/run.sh', 'lab/inner.test.ts': 'lab/run.sh' }
export const EXAMPLES = ['test/examples.test.ts']
export const BUILD = { folder: '.output', from: ['src/app/**'], command: ['npm', 'run', 'build'] }
export const RULES = [
  { files: ['package.json', 'package-lock.json'], tests: 'everything', why: 'it changes what every test runs with' },
  { files: ['README.md', 'docs/**'], tests: [], why: 'documents' },
  { files: ['tools/by-hand.ts'], tests: [], why: 'started by hand' },
  { files: ['lab/**'], tests: ['lab/run.sh'], why: 'the lab' },
]
`,
}

let work: string
let template: string
let copies = 0

/** A folder of its own in the scratch folder of this file. */
export const scratch = (name: string) => join(work, `${name}-${copies++}`)

/** Makes the small repository once for the test file, and removes all scratch folders after it. */
export function makeSmallRepository(): void {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })
  beforeAll(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), 'dbos-ui-scripts-test-')))
    template = join(work, 'template')
    new Repo(template).write(FILES)
    for (const name of ['test', 'test-command.ts', 'test-names.ts', 'test-process.ts'])
      cpSync(join('scripts', name), join(template, 'scripts', name))
    mkdirSync(join(template, 'node_modules'))
    for (const name of ['vitest', '@vitest'])
      symlinkSync(realpathSync(join('node_modules', name)), join(template, 'node_modules', name))
    git(template, 'init', '-q', '-b', 'main')
    new Repo(template).commit()
    git(template, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  })

  afterAll(() => rmSync(work, { recursive: true, force: true }))
}

export const environment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      !/^(GIT_|VITEST|TEST$|TEST_|NODE_ENV$|NODE_V8_COVERAGE$|PHAROS_|STORE_|DBOS_PG_|OLD_PG_|E2E_|ACCEPT_)/.test(
        name,
      ),
  ),
)

export function git(cwd: string, ...args: string[]) {
  const identity = [
    '-c',
    'user.name=Small',
    '-c',
    'user.email=small@example.test',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
  ]
  const done = spawnSync('git', [...identity, ...args], { cwd, encoding: 'utf8', env: environment })
  if (done.status !== 0) throw new Error(`git ${args[0]}: ${done.stderr}`)
  return done.stdout.trim()
}

export class Repo {
  readonly root: string
  constructor(root: string) {
    this.root = root
  }
  write(files: Record<string, string>) {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(this.root, name)), { recursive: true })
      writeFileSync(join(this.root, name), text)
    }
    return this
  }
  remove(...names: string[]) {
    for (const name of names) rmSync(join(this.root, name))
    return this
  }
  commit() {
    git(this.root, 'add', '-A')
    git(this.root, 'commit', '-qm', 'change')
    return this
  }
  asMain() {
    this.commit()
    git(this.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    return this
  }
  async command(
    args: string[],
    { cwd = this.root, env }: { cwd?: string; env?: Record<string, string> } = {},
  ) {
    const done = await new Promise<{ code: number; out: string; err: string }>(
      (resolve, reject) => {
        const options = { cwd, env: { ...environment, ...env }, maxBuffer: 2 ** 26 }
        execFile(join(this.root, 'scripts/test'), args, options, (error, out, err) => {
          if (error && typeof error.code !== 'number') reject(error)
          else resolve({ code: Number(error?.code ?? 0), out: plain(out), err: plain(err) })
        })
      },
    )
    const log = join(this.root, 'ran.log')
    const ran = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).sort() : []
    rmSync(log, { force: true })
    return { ...done, ran }
  }
  list(...args: string[]) {
    return this.command(['--list', ...args])
  }
  /** Closes the read end of the command's stdout as soon as beats.log exists, as `| head` does when it has enough. */
  async closeOutput(args: string[], { env = {} }: { env?: Record<string, string> } = {}) {
    const child = spawn(join(this.root, 'scripts/test'), args, {
      cwd: this.root,
      env: { ...environment, ...env },
    })
    let err = ''
    child.stderr.on('data', (chunk) => (err += chunk))
    const ended = once(child, 'exit')
    while (!existsSync(join(this.root, 'beats.log'))) {
      if (child.exitCode !== null) throw new Error(`the command ended before beats.log: ${err}`)
      await sleep(20)
    }
    child.stdout.destroy()
    const [code] = await ended
    return { code, err: plain(err) }
  }
  /**
   * Sends the signal as soon as beats.log exists, and looks if that file still grows after the end of the command. The
   * signal goes to the command alone; with `group` to all that runs in its process group, as for Ctrl-C. With `again`
   * the same signal follows as soon as ran.log exists. With `closed` nothing reads what the command writes any more, as
   * after a closed terminal.
   */
  async stop(
    signal: NodeJS.Signals,
    args: string[],
    { group = false, again = false, closed = false, env = {} } = {},
  ) {
    const child = spawn(join(this.root, 'scripts/test'), args, {
      cwd: this.root,
      env: { ...environment, ...env },
      detached: group,
    })
    let [out, err] = ['', '']
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (err += chunk))
    const ended = once(child, 'exit')
    const [beats, log] = [join(this.root, 'beats.log'), join(this.root, 'ran.log')]
    for (const file of again ? [beats, log] : [beats]) {
      while (!existsSync(file)) {
        if (child.exitCode !== null) throw new Error(`the command ended before the signal: ${err}`)
        await sleep(20)
      }
      if (closed) for (const output of [child.stdout, child.stderr]) output.destroy()
      const pid = child.pid ?? 0
      process.kill(group ? -pid : pid, signal)
    }
    const [code] = await ended
    const before = readFileSync(beats, 'utf8').length
    await sleep(500)
    return {
      code,
      out: plain(out),
      err: plain(err),
      alive: readFileSync(beats, 'utf8').length > before,
      ran: existsSync(log) ? readFileSync(log, 'utf8') : '',
    }
  }
}

// Vitest colors its output where CI or FORCE_COLOR is set.
const plain = (text: string) => stripVTControlCharacters(text)

// Goes on after each signal, as a browser's driver does after SIGTERM, and ends by itself after 30 seconds.
export const BEATS = `
import { appendFileSync } from 'node:fs'
for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, () => {})
const end = Date.now() + 30_000
setInterval(() => (Date.now() < end ? appendFileSync('beats.log', '.') : (appendFileSync('ran.log', 'nobody ended it\\n'), process.exit())), 20)
`

export function repo(): Repo {
  const root = scratch('copy')
  cpSync(template, root, { recursive: true, verbatimSymlinks: true })
  return new Repo(root)
}

export const lines = (...rows: [string, string, string][]) =>
  rows.map((row) => `${row.join('\t')}\n`).join('')

export const UNIT = [
  'test/built.test.ts',
  'test/high.test.ts',
  'test/light/plain.test.ts',
  'test/low.test.ts',
  'test/reads.test.ts',
  'test/shape.test.ts',
]
export const everything = (detail: string, tests = UNIT) =>
  lines(...tests.map((name): [string, string, string] => [name, 'everything', detail]))
export const unknown = (detail: string, tests = UNIT) =>
  lines(...tests.map((name): [string, string, string] => [name, 'unknown', detail]))

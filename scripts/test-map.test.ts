import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize } from 'node:path'
import { parseAst } from 'vite'
import { afterAll, describe, expect, it } from 'vitest'
import { loadMap, matches } from './select-tests.ts'

const repo = join(import.meta.dirname, '..')
const map = loadMap()

// Not on a list of the map, and read by no harness or store job either. Every other file is searched.
const readByNoJob: [RegExp, string][] = [
  [/^src\/.*\.test\.tsx?$/, 'unit tests, run by npm run check'],
  [/^vitest\.(acceptance\.)?config\.ts$/, 'the settings of npm test and of the acceptance sweep'],
  [/^tsconfig\.json$/, 'its include is for the type check of npm run check'],
  [/^biome\.json$/, 'the lint settings'],
  [/ignore$/, 'names what to leave out'],
  [/^scripts\/test-map\.json$/, 'holds the lists themselves'],
]

// Messages of the app that tell the user to open a document. The app opens none.
const messages = ['src/server/dbos/filters.ts', 'src/server/dbos/listOrder.ts']

// The package scripts that the jobs start, by the file that holds them. npm also runs the pre and
// post forms of each, and npm ci runs those of installHooks.
const started: Record<string, string[]> = {
  'package.json': ['build'],
  'tests/package.json': ['typecheck'],
}
// The Vitest configurations that STORE_SUITE names for scripts/run-store-tests.sh: vitest.<suite>.config.ts.
const storeSuites = ['contract', 'store']
const installHooks = ['install', 'prepublish', 'prepare']

const betweenWords = /[\s"'`=,;:()[\]{}<>|&]+/

// The strings of a TypeScript or JavaScript file that can be a path, none from a comment. The strings
// of one call are one path, as in join(root, 'docs', 'operations.md'). A string with a space can be a
// command, so its words with a slash and an extension count.
function stringsOf(name: string, source: string): string[] {
  const found: string[] = []
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (typeof node !== 'object' || node === null) return
    const record = node as Record<string, unknown>
    if (record.type === 'Literal' && typeof record.value === 'string') found.push(record.value)
    if (record.type === 'TemplateElement') found.push((record.value as { raw: string }).raw)
    if (record.type === 'CallExpression') {
      const given = record.arguments as { type: string; value?: unknown }[]
      const isText = (item: { value?: unknown }) => typeof item.value === 'string'
      const texts = given.filter(isText)
      if (texts.length > 1 && !texts.some((item) => /\s/.test(item.value as string))) {
        found.push(texts.map((item) => item.value).join('/'))
        visit(record.callee)
        visit(given.filter((item) => !isText(item)))
        return
      }
    }
    for (const value of Object.values(record)) visit(value)
  }
  visit(parseAst(source, { lang: name.endsWith('x') ? 'tsx' : 'ts' }))
  return found.flatMap((text) =>
    /\s/.test(text) ? text.split(betweenWords).filter((word) => /\/.*\.\w+$/.test(word)) : [text],
  )
}

// The words of any other file, without its comments. "tests" alone is a word of its prose.
function wordsOf(name: string, source: string): string[] {
  let code = source.replace(name.endsWith('.sql') ? /--.*$/gm : /(^|\s)#.*$/gm, '')
  if (name.endsWith('.css')) code = source.replace(/\/\*[\s\S]*?\*\//g, '')
  if (started[name]) {
    const runs = [...installHooks, ...started[name]].flatMap((key) => [
      `pre${key}`,
      key,
      `post${key}`,
    ])
    code = runs.map((key) => JSON.parse(source).scripts[key]).join('\n')
  }
  return code.split(betweenWords).filter((word) => word !== 'tests')
}

// The files of `all` that a source names: by path, by the end of a path, or by a folder that holds it.
function filesNamedIn(name: string, source: string, all: string[]): string[] {
  const words = /\.([cm]?[jt]s|tsx)$/.test(name) ? stringsOf(name, source) : wordsOf(name, source)
  const found = new Set<string>()
  for (const word of words) {
    const path = word.replace(/[*?].*$/, '').replace(/\/$/, '')
    const bare = path.replace(/^(\.{0,2}\/)+/, '')
    if (/^[./]*$/.test(path)) continue
    // The shell's test command and a command of the harness; scripts/test is named by its path.
    if (path === 'test') continue
    const relative = /^\.\.?\//.test(path)
    const beside = normalize(join(dirname(name), path))
    const inside = (folder: string) => (file: string) => file.startsWith(`${folder}/`)
    const exact = all.filter(
      (file) => file === beside || (relative && file.replace(/\.[a-z]+$/, '') === beside),
    )
    const loose = all.filter(
      (file) =>
        file === bare ||
        file.endsWith(`/${bare}`) ||
        inside(bare)(file) ||
        (relative && inside(beside)(file)),
    )
    const named = exact.length > 0 ? exact : loose
    for (const file of named) found.add(file)
  }
  return [...found].sort()
}

describe('the search for the files that the code reads', () => {
  const all = [
    'docs/operations.md',
    'docs/adr/0001-x.md',
    'docs/order.txt',
    'scripts/check.ts',
    'scripts/test',
    'tests/e2e/a.ts',
    'tests/shell/a.ts',
  ]

  it.each([
    ['tests/store/a.test.ts', "readFileSync('docs/operations.md')", ['docs/operations.md']],
    ['tests/store/a.test.ts', "read(join(root, 'docs', 'operations.md'))", ['docs/operations.md']],
    ['tests/store/a.test.ts', 'read(`$' + '{root}/docs/operations.md`)', ['docs/operations.md']],
    ['tests/store/a.test.ts', "read(join(docs, 'operations.md'))", ['docs/operations.md']],
    ['tests/store/a.test.ts', "readdirSync(join(root, 'docs/adr'))", ['docs/adr/0001-x.md']],
    ['tests/store/a.test.ts', "glob('docs/adr/*.md')", ['docs/adr/0001-x.md']],
    ['tests/store/a.test.ts', "import { x } from '../../scripts/check'", ['scripts/check.ts']],
    ['tests/store/a.test.ts', "execSync('node scripts/check.ts --all')", ['scripts/check.ts']],
    ['tests/store/a.test.ts', "run('node scripts/check.ts', 'a label')", ['scripts/check.ts']],
    ['src/a.tsx', "import text from '../docs/order.txt?raw'", ['docs/order.txt']],
    ['package.json', '{"scripts":{"prebuild":"node scripts/check.ts"}}', ['scripts/check.ts']],
    ['package.json', '{"scripts":{"postbuild":"node scripts/check.ts"}}', ['scripts/check.ts']],
    ['.gitea/workflows/ci.yml', '        run: scripts/test --all --suite unit', ['scripts/test']],
    ['package.json', '{"scripts":{"prepare":"node scripts/check.ts"}}', ['scripts/check.ts']],
    ['tests/package.json', '{"scripts":{"postinstall":"cat docs/order.txt"}}', ['docs/order.txt']],
    ['scripts/run.sh', 'docker cp docs/order.txt "$runner":/work', ['docs/order.txt']],
    ['scripts/run.sh', 'node scripts/check.ts', ['scripts/check.ts']],
    ['.gitea/workflows/store.yml', '        run: node scripts/check.ts', ['scripts/check.ts']],
    [
      'Dockerfile',
      'COPY docs ./docs',
      ['docs/adr/0001-x.md', 'docs/operations.md', 'docs/order.txt'],
    ],
  ])('finds in %s: %s', (name, source, files) => {
    expect(filesNamedIn(name, source, all)).toEqual(files)
  })

  it.each([
    ['tests/store/a.test.ts', '// see docs/operations.md'],
    ['tests/store/a.test.ts', "fail('read operations.md in docs first')"],
    ['tests/e2e/b.ts', "import { x } from './a.ts'"],
    ['scripts/run.sh', '# the numbers are in docs/operations.md'],
    ['scripts/run.sh', 'if test -d tests/node_modules; then'],
    ['tests/harness/cli.ts', "if (command === 'test') run()"],
    ['migrations/1.sql', '-- see docs/operations.md'],
    ['package.json', '{"scripts":{"check":"node scripts/check.ts"}}'],
  ])('finds no file in %s: %s', (name, source) => {
    expect(filesNamedIn(name, source, all).filter((file) => file !== 'tests/e2e/a.ts')).toEqual([])
  })
})

describe('the files that the map lets skip the harness and store jobs', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8' })
    .split('\0')
    .filter((name) => name !== '' && existsSync(join(repo, name)))
  const listed = tracked.filter((name) =>
    [...map.docsOnly, ...map.cannotReachApp].some((pattern) => matches(pattern, name)),
  )
  const searched = tracked.filter(
    (name) => !listed.includes(name) && !readByNoJob.some(([pattern]) => pattern.test(name)),
  )
  const read = (name: string) => readFileSync(join(repo, name), 'utf8')
  const readers = searched.flatMap((name) =>
    filesNamedIn(name, read(name), tracked).map((file) => ({ file, name })),
  )
  const inStoreTests = (name: string) => name.startsWith('tests/store/')

  it('are read by nothing in the app, its image or a harness test', () => {
    expect(listed.length).toBeGreaterThan(100)
    expect(
      readers.filter(({ file, name }) => listed.includes(file) && !inStoreTests(name)),
    ).toEqual(messages.map((name) => ({ file: 'docs/index-recipes.md', name })))
  })

  it('are read by the store tests only where storeDocs names them', () => {
    const files = readers
      .filter(({ file, name }) => listed.includes(file) && inStoreTests(name))
      .map(({ file }) => file)
    expect([...new Set(files)].sort()).toEqual([...map.storeDocs].sort())
  })

  it('include no store test that a harness test reads', () => {
    const harness = /^tests\/(e2e|harness)\//
    expect(readers.filter(({ file, name }) => inStoreTests(file) && harness.test(name))).toEqual([])
  })

  // The jobs are in the private CI, which the public repository leaves out.
  const privateCi = existsSync(join(repo, '.gitea'))
  it.runIf(privateCi)(
    'are searched for in the command of every package script those jobs start',
    () => {
      const code = searched.filter((name) => /\.(yml|sh|json)$/.test(name)).map(read)
      const suites = /\bnpm (?:run ([a-z][\w:-]*)|(test)\b)|\bSTORE_SUITE(?:: |:-)([\w:-]+)/g
      const found = code.flatMap((text) =>
        [...text.replace(/(^|\s)#.*$/gm, '').matchAll(suites)].map((m) => m[1] ?? m[2] ?? m[3]),
      )
      expect([...new Set(found)].sort()).toEqual(
        [...Object.values(started).flat(), ...storeSuites].sort(),
      )
      for (const suite of storeSuites) expect(searched).toContain(`vitest.${suite}.config.ts`)
    },
  )
})

describe('the stylesheet of the app', () => {
  const root = mkdtempSync(join(tmpdir(), 'app-styles-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('takes its class names from src only, so no word of a listed file changes the app', () => {
    cpSync(join(repo, 'src/styles.css'), join(root, 'src/styles.css'))
    cpSync(join(repo, 'src/styles'), join(root, 'src/styles'), { recursive: true })
    symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'))
    writeFileSync(join(root, 'src/page.tsx'), '<p className="top-[1893px]" />')
    for (const name of ['README.md', 'docs/a.md', 'scripts/a.test.ts', 'tests/shell/a.ts']) {
      mkdirSync(dirname(join(root, name)), { recursive: true })
      writeFileSync(join(root, name), '<p class="top-[2893px]">')
    }
    const cli = join(repo, 'node_modules/@tailwindcss/cli/dist/index.mjs')
    const css = execFileSync(process.execPath, [cli, '-i', 'src/styles.css'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    expect(css).toContain('1893px')
    expect(css).not.toContain('2893px')
  })
})

import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { constants } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { Vitest } from 'vitest/node'
import { isCode, matches, Names } from './test-names.ts'
import { onStop, runProgram, STOPS } from './test-process.ts'
import { BUILD, RULES, STARTED, SUITES } from './test-suites.ts'

export type Suite = {
  name: string
  /** The globs of its test files. A file of several suites runs in the first one, unless --suite names another. */
  files: string[]
  /** It runs after every merge, so the forms without --suite cover it. */
  afterMerge?: true
  /** What it needs on the machine. */
  needs: string
  /**
   * Names the tests of the suite that a changed file selects, from all of them, in place of what Vitest and the search
   * find. A test file of another suite is never asked about, because it selects only itself and the tests that use it.
   */
  chosenBy?: (file: string, tests: string[]) => string[]
  /** What has to be there. Where `check`, a bash command, fails, the suite does not run and `missing` says how to get it. */
  requires?: { check: string; missing: string }[]
} & (
  | {
      /** Its Vitest configuration. Without one, each test file is a bash script that ends with a line like "12 checks passed". */
      config?: string
      containers?: (run: string) => Containers
      playwright?: undefined
    }
  | {
      /** Its Playwright configuration. */
      config: string
      /** Playwright lists the tests of the configuration with these variables, without the services that a run needs. */
      playwright: Record<string, string>
      containers: (run: string) => Containers
    }
)

/** What runs a suite elsewhere than in this checkout. `run` is the same for all that one run starts, and for no other. */
export type Containers = {
  /** The test files follow it: for Vitest by name, for Playwright as patterns. Without files it runs the whole suite. */
  start: [string, ...string[]]
  env?: Record<string, string>
  /** Removes what `start` left when it was stopped. */
  remove: [string, ...string[]]
}

export type Build = {
  /** A test that names this folder uses the built application. */
  folder: string
  /** The files that the build starts from. */
  from: string[]
  command: [string, ...string[]]
}

/** Every matching rule adds its tests to what Vitest and the search find; [] says that a file without a test is right. */
export type Rule = { files: string[]; tests: string[] | 'everything'; why: string }

type Reason = 'changed' | 'affected' | 'everything' | 'unknown'
type Choice = Map<string, { reason: Reason; detail: string }>
type Selection = { choice: Choice; notes: string[]; uncovered: boolean }

const ROOT = path.resolve(import.meta.dirname, '..')
const OWN = [
  'scripts/test',
  'scripts/test-command.ts',
  'scripts/test-names.ts',
  'scripts/test-process.ts',
  'scripts/test-suites.ts',
  ...SUITES.flatMap((suite) => suite.containers?.('').start ?? []),
]
/** What `requires` asks gets this time to answer: a Docker that is starting can take for ever. */
const ANSWER = 20_000

// Taken before Vitest is loaded: it sets NODE_ENV, which would change what the build makes.
const ENVIRONMENT = { ...process.env }

// stdout is for the choice alone, and a configuration that Vitest loads here can print.
console.log = console.info = console.error

/** The choice cannot be computed; the message says why. */
class Unknown extends Error {}

/** The command ends before it chooses or runs anything. */
class Stop extends Error {
  readonly code: 1 | 2
  constructor(code: 1 | 2, message: string) {
    super(message)
    this.code = code
  }
}

const say = (text: string) => process.stderr.write(`scripts/test: ${text}\n`)
const byCodePoint = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
const firstLine = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/\n[\s\S]*$/, '')

function leave(signal: NodeJS.Signals): never {
  say(
    `stopped by ${signal} before the end. To go on: ${['scripts/test', ...process.argv.slice(2)].join(' ')}`,
  )
  process.exit(128 + constants.signals[signal])
}

function git(
  args: string[],
  { unknown, input }: { unknown?: string; input?: string } = {},
): Buffer {
  const done = spawnSync('git', ['-C', ROOT, ...args], { input, maxBuffer: 2 ** 30 })
  if (done.status === 0) return done.stdout
  // Ctrl-C ends git before this process can answer it, and says nothing about the repository.
  if (done.signal && STOPS.includes(done.signal)) leave(done.signal)
  if (unknown !== undefined) throw new Unknown(unknown)
  throw new Stop(
    1,
    `git ${args[0]} failed: ${done.error?.message ?? done.stderr.toString().trim()}`,
  )
}

const fileNames = (output: Buffer) => output.toString().split('\0').filter(Boolean)
const untrackedFiles = () => fileNames(git(['ls-files', '-z', '--others', '--exclude-standard']))
const isFile = (file: string) =>
  statSync(path.join(ROOT, file), { throwIfNoEntry: false })?.isFile() ?? false
const readText = (file: string): [string, string] => [
  file,
  readFileSync(path.join(ROOT, file), 'utf8'),
]

const suitesOf = (file: string) =>
  Object.hasOwn(STARTED, file) ? [] : SUITES.filter((suite) => matches(file, suite.files))

function mergeBase(base: string): string {
  const commit = git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`], {
    unknown: `no commit named ${base}`,
  })
  return git(['merge-base', commit.toString().trim(), 'HEAD'], {
    unknown: `no common commit of ${base} and HEAD`,
  })
    .toString()
    .trim()
}

function changedFiles(fork: string): string[] {
  const changed = git(
    ['diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', fork, '--'],
    { unknown: 'git diff failed' },
  )
  return [...new Set([...fileNames(changed), ...untrackedFiles()])].sort(byCodePoint)
}

function textsAt(commit: string, files: string[]): [file: string, text: string][] {
  const asked = files.filter((file) => !file.includes('\n'))
  const output = git(['cat-file', '--batch'], {
    input: asked.map((file) => `${commit}:${file}\n`).join(''),
    unknown: 'git cat-file failed',
  })
  const texts: [string, string][] = []
  let at = 0
  for (const file of asked) {
    const end = output.indexOf('\n', at)
    const size = / blob (\d+)$/.exec(output.toString('utf8', at, end))?.[1]
    at = end + 1
    if (size === undefined) continue
    texts.push([file, output.toString('utf8', at, at + Number(size))])
    at += Number(size) + 1
  }
  return texts
}

async function openVitest(config: string): Promise<Vitest> {
  const { createVitest } = await import('vitest/node')
  // Vitest 5.1.0 keeps an import that it could not resolve in its file cache, also when the module exists by now.
  const options = {
    root: ROOT,
    config: path.join(ROOT, config),
    watch: false,
    related: [],
    reporters: [],
    fsModuleCache: false,
  }
  return createVitest(options, {}, { stdout: process.stderr })
}

/**
 * Adds to `found`, the tests of each file, what Vitest finds: the answer of `vitest list --changed`. Vitest does not say
 * which file leads to a test and takes about 30 ms per question, so it gets one question for all files. It is asked about
 * single files only where the search found nothing for a file, or where Vitest has a test that the search did not find.
 */
async function addVitestTests(found: Map<string, Set<string>>): Promise<void> {
  const files = [...found.keys()].filter(isCode)
  if (files.length === 0) return
  const opened = await Promise.allSettled(
    SUITES.flatMap(({ config, playwright }) => (config && !playwright ? [openVitest(config)] : [])),
  )
  const open = opened.flatMap((one) => (one.status === 'fulfilled' ? [one.value] : []))
  try {
    for (const one of opened) if (one.status === 'rejected') throw one.reason
    for (const vitest of open) {
      const ask = async (some: string[]) => {
        vitest.config.related = some.map((file) => path.join(ROOT, file))
        return (await vitest.getRelevantTestSpecifications()).map((specification) =>
          path.relative(ROOT, specification.moduleId),
        )
      }
      const addEach = async (some: string[]): Promise<void> => {
        const tests = some.length > 0 ? await ask(some) : []
        if (some.length === 1) for (const test of tests) found.get(some[0] ?? '')?.add(test)
        if (some.length < 2 || tests.length === 0) return
        const half = Math.ceil(some.length / 2)
        await addEach(some.slice(0, half))
        await addEach(some.slice(half))
      }
      await addEach(files.filter((file) => found.get(file)?.size === 0))
      const all = new Set([...found.values()].flatMap((tests) => [...tests]))
      if ((await ask(files)).some((test) => !all.has(test))) await addEach(files)
    }
  } catch (error) {
    throw new Unknown(`Vitest failed: ${firstLine(error)}`)
  } finally {
    // An open instance ends this process itself on a signal, before the run that follows has ended.
    await Promise.all(open.map((vitest) => vitest.close()))
  }
}

class Repository {
  readonly files = [
    ...new Set([...fileNames(git(['ls-files', '-z', '--cached'])), ...untrackedFiles()]),
  ].filter(isFile)
  /** The test files of every suite, sorted. */
  readonly tests = this.files.filter((file) => suitesOf(file).length > 0).sort(byCodePoint)

  testsOf(scope: Suite[]): string[] {
    return this.tests.filter((test) => suitesOf(test).some((suite) => scope.includes(suite)))
  }

  names(deleted: string[] = [], older: [string, string][] = []): Names {
    return new Names(
      [...this.files, ...deleted],
      [...this.files.filter(isCode).map(readText), ...older],
    )
  }
}

/** What the suites with a chooser of their own select for the file. A deleted test file selects nothing. */
function askChoosers(file: string, isDeleted: boolean, repository: Repository): string[] {
  const own = suitesOf(file)
  return SUITES.flatMap((suite) => {
    const isAsked = own.length === 0 || (own.includes(suite) && !isDeleted)
    if (!suite.chosenBy || !isAsked) return []
    try {
      return suite.chosenBy(file, repository.testsOf([suite]))
    } catch (error) {
      throw new Unknown(`the choice for the suite ${suite.name} failed: ${firstLine(error)}`)
    }
  })
}

async function choose(repository: Repository, base: string, scope: Suite[]): Promise<Selection> {
  const { files, tests } = repository
  const all = (reason: Reason, detail: string) =>
    select(new Map(tests.map((test) => [test, { reason, detail }])))

  function select(choice: Choice): Selection {
    const inScope = new Set(repository.testsOf(scope))
    const left = SUITES.flatMap((suite) => {
      const own = tests.filter((test) => !inScope.has(test) && suitesOf(test)[0] === suite)
      const reached = own.filter((test) => choice.has(test))
      return reached.length > 0 ? [`${suite.name} (${reached.length} of ${own.length})`] : []
    })
    const notes =
      left.length > 0
        ? [
            `not in this choice: ${left.join(', ')}. scripts/test --suite NAME runs what the change reaches there`,
          ]
        : []
    return {
      choice: new Map([...choice].filter(([test]) => inScope.has(test))),
      notes,
      uncovered: false,
    }
  }

  try {
    const fork = mergeBase(base)
    const changed = changedFiles(fork)
    const deleted = changed.filter((file) => !files.includes(file))
    const names = repository.names(
      deleted,
      deleted.length > 0 ? textsAt(fork, changed.filter(isCode)) : [],
    )

    const selected = new Map<string, Set<string>>()
    for (const file of changed) {
      const rules = RULES.filter((rule) => matches(file, rule.files))
      if (OWN.includes(file) || rules.some((rule) => rule.tests === 'everything'))
        return all('everything', file)
      const reached = names.reach(file)
      const configured = SUITES.filter((suite) => suite.config && reached.has(suite.config))
      const listed = rules.flatMap((rule) => rule.tests)
      const isTest = suitesOf(file).length > 0
      const found = tests.filter((test) => {
        const suites = suitesOf(test)
        if (!isTest && suites.some((suite) => suite.chosenBy)) return false
        return (
          reached.has(test) ||
          matches(test, listed) ||
          suites.some((suite) => configured.includes(suite))
        )
      })
      const known = isCode(file) || isTest || rules.length > 0 || found.length > 0
      if (!known) return all('everything', file)
      selected.set(file, new Set(found))
    }
    await addVitestTests(selected)
    for (const [file, found] of selected)
      for (const test of askChoosers(file, deleted.includes(file), repository)) found.add(test)

    const choice: Choice = new Map()
    for (const file of changed)
      if (tests.includes(file)) choice.set(file, { reason: 'changed', detail: file })
    for (const [file, found] of selected)
      for (const test of found)
        if (!choice.has(test)) choice.set(test, { reason: 'affected', detail: file })
    const selection = select(choice)
    for (const [file, found] of selected) {
      const ruled = suitesOf(file).length > 0 || RULES.some((rule) => matches(file, rule.files))
      if (found.size === 0 && isCode(file) && !ruled) {
        const gone = deleted.includes(file)
        selection.notes.push(
          gone
            ? `no test covered ${file}, which is deleted`
            : `no test covers ${file}: add a test, or a row in RULES of scripts/test-suites.ts`,
        )
        selection.uncovered ||= !gone
      } else if (found.size > 0 && ![...found].some((test) => selection.choice.has(test))) {
        const suites = new Set([...found].flatMap((test) => suitesOf(test).slice(0, 1)))
        const names = [...suites].map((suite) => suite.name).join(' and ')
        selection.notes.push(`${file} is reached only by the suite ${names}`)
      }
    }
    return selection
  } catch (error) {
    if (!(error instanceof Unknown)) throw error
    const selection = all('unknown', error.message)
    selection.notes.unshift(`everything, because the choice cannot be computed: ${error.message}`)
    return selection
  }
}

type Job = { suite: Suite; files: string[] }

type PlaywrightSuite = { file: string; specs: unknown[]; suites?: PlaywrightSuite[] }

/** The files in which Playwright finds a test. A file that ends the process while it is loaded is not among them. */
async function listPlaywright(
  config: string,
  patterns: string[],
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const file = path.join(ROOT, config)
  const tool = createRequire(file).resolve('@playwright/test/cli')
  const output: Buffer[] = []
  const problem = await runProgram(
    process.execPath,
    [tool, 'test', '--config', file, '--list', '--reporter=json', ...patterns],
    {
      cwd: ROOT,
      env,
      quiet: true,
      onOutput: (piece) => output.push(piece),
    },
  )
  const text = Buffer.concat(output).toString()
  if (!text.trim()) throw new Error(problem ?? 'it printed no list')
  const { config: read, suites, errors } = JSON.parse(text)
  if (errors.length > 0) throw new Error(errors[0].message)
  const hasTest = ({ specs, suites: inner = [] }: PlaywrightSuite): boolean =>
    specs.length > 0 || inner.some(hasTest)
  return (suites as PlaywrightSuite[])
    .filter(hasTest)
    .map((suite) => path.relative(ROOT, path.join(read.rootDir, suite.file)))
}

async function listVitest(config: string): Promise<string[]> {
  const vitest = await openVitest(config)
  const files = (await vitest.globTestSpecifications()).map(({ moduleId }) =>
    path.relative(ROOT, moduleId),
  )
  await vitest.close()
  return files
}

/** What is wrong with the job, in words; nothing when every file had a test and all passed. */
async function runJob(
  { suite, files }: Job,
  whole: boolean,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const problems: string[] = []
  const failed = (what: string, problem: string) =>
    `suite ${suite.name} failed (${what}: ${problem}). It needs ${suite.needs}`
  const { config, playwright } = suite
  if (!config) {
    for (const file of files) {
      const output: Buffer[] = []
      const problem = await runProgram('bash', [file], {
        cwd: ROOT,
        env,
        onOutput: (piece) => output.push(piece),
      })
      const proof = /(^|\n)[1-9]\d* checks? passed\s*$/.test(Buffer.concat(output).toString())
      if (problem) problems.push(failed(file, problem))
      else if (!proof)
        problems.push(
          `${file} did not end with a line like "12 checks passed", so it counts as a file without a test`,
        )
    }
    return problems
  }

  const folder = path.dirname(config)
  const pattern = (file: string) => `/${path.relative(folder, file).replace(/[^\w/]/g, '\\$&')}$`
  let taken: Set<string>
  try {
    taken = new Set(
      playwright
        ? await listPlaywright(config, whole ? [] : files.map(pattern), { ...env, ...playwright })
        : await listVitest(config),
    )
  } catch (error) {
    const tool = playwright ? 'Playwright' : 'Vitest'
    const why = `${tool} failed: ${firstLine(error)}`
    return [`suite ${suite.name} did not run, ${why}. Its files: ${files.join(' ')}`]
  }
  // Both pass over a file that their configuration does not take, and without a file they run everything.
  for (const file of files)
    if (!taken.has(file))
      problems.push(
        playwright
          ? `Playwright finds no test in ${file} with ${config}, so it did not run`
          : `${config} does not take ${file}, so it did not run`,
      )
  const left = files.filter((file) => taken.has(file))
  if (left.length === 0) return problems

  const containers = suite.containers?.(String(process.pid))
  if (containers) {
    const { start, env: more, remove } = containers
    const [program, ...args] = start
    const named = whole ? [] : left.map((file) => (playwright ? pattern(file) : file))
    const problem = await runProgram(program, [...args, ...named], {
      cwd: ROOT,
      env: { ...env, ...more },
      remove,
    })
    return problem ? [...problems, failed(start.join(' '), problem)] : problems
  }
  const named = whole ? [] : left.map((file) => path.join(ROOT, file))
  const args = [path.join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', '-c', config, ...named]
  const problem = await runProgram(process.execPath, args, { cwd: ROOT, env })
  return problem ? [...problems, failed('Vitest', problem)] : problems
}

/** The jobs whose suite has all that it requires. The others are named in `problems`. */
async function equipped(jobs: Job[], env: NodeJS.ProcessEnv, problems: string[]): Promise<Job[]> {
  const answers = new Map<string, string | undefined>()
  const ready: Job[] = []
  for (const job of jobs) {
    const missing: string[] = []
    for (const { check, missing: how } of job.suite.requires ?? []) {
      if (!answers.has(check)) {
        const options = { cwd: ROOT, env, quiet: true, limit: ANSWER }
        answers.set(check, await runProgram('bash', ['-c', check], options))
      }
      const problem = answers.get(check)
      if (problem) missing.push(`${how} (${check}: ${problem})`)
    }
    if (missing.length === 0) ready.push(job)
    else
      problems.push(
        `suite ${job.suite.name} did not run, it needs ${missing.join(' and ')}. Its files: ${job.files.join(' ')}`,
      )
  }
  return ready
}

async function run(repository: Repository, jobs: Job[], whole = false): Promise<boolean> {
  const local = new Set(git(['rev-parse', '--local-env-vars']).toString().split('\n'))
  // Vitest offers to install a missing package, and ends with 0 when no one can answer. With this variable it fails.
  const env = {
    ...Object.fromEntries(Object.entries(ENVIRONMENT).filter(([name]) => !local.has(name))),
    VITEST_SKIP_INSTALL_CHECKS: '1',
  }
  const problems: string[] = []
  let ready = await equipped(jobs, env, problems)
  const built = repository.names().reach(BUILD.folder)
  // A suite in containers builds there.
  const onBuild = ready.filter(
    ({ suite, files }) => !suite.containers && files.some((file) => built.has(file)),
  )
  if (onBuild.length > 0) {
    const [program, ...args] = BUILD.command
    const problem = await runProgram(program, args, { cwd: ROOT, env })
    if (problem) {
      const suites = onBuild.map(({ suite }) => suite.name).join(', ')
      problems.push(
        `${BUILD.command.join(' ')} failed (${problem}), so these suites did not run: ${suites}`,
      )
      ready = ready.filter((job) => !onBuild.includes(job))
    }
  }
  for (const job of ready) problems.push(...(await runJob(job, whole, env)))
  problems.forEach(say)
  if (problems.length === 0) say('every test file passed')
  return problems.length === 0
}

/** One job per suite; a file of several suites goes to the first of them. */
function jobsFor(files: string[], suites: Suite[]): Job[] {
  const suiteOf = (file: string) => suitesOf(file).find((suite) => suites.includes(suite))
  return suites
    .map((suite) => ({ suite, files: files.filter((file) => suiteOf(file) === suite) }))
    .filter((job) => job.files.length > 0)
}

const help = () => `Run the tests of this repository.

  scripts/test FILE...                      run these test files
  scripts/test [--base REF]                 run what changed since REF (default origin/main), committed or not
  scripts/test --list [--base REF]          print that choice and run nothing
  scripts/test --all                        run everything

  --suite NAME limits the last three forms to one suite. Without it they cover the suites marked with *, which run
  after every merge. FILE runs with the first suite that has it:

${SUITES.map(({ name, afterMerge, needs }) => `  ${name.padEnd(18)}${afterMerge ? '*' : ' '} needs ${needs}`).join('\n')}

A signal that stops the command gives 128 plus its number, such as 130 for Ctrl-C, and a closed output 141. After a stop the containers
of the run are removed, for up to 60 seconds or SCRIPTS_TEST_REMOVAL_SECONDS. This repository's suites and its own
list of what selects what: scripts/test-suites.ts.
`

function readOptions(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        all: { type: 'boolean' },
        base: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        list: { type: 'boolean' },
        suite: { type: 'string' },
      },
    })
  } catch (error) {
    throw new Stop(2, `${firstLine(error)} (see scripts/test --help)`)
  }
}

function parse(args: string[]) {
  const { values, positionals } = readOptions(args)
  const choosing = values.list || values.base !== undefined
  if (
    (positionals.length > 0 && (values.all || choosing || values.suite !== undefined)) ||
    (values.all && choosing)
  ) {
    const forms =
      'FILE, --list and --all, which npm test adds, are separate forms: scripts/test FILE runs single files'
    throw new Stop(2, `${forms}. --base goes with --list or alone, --suite with any form but FILE`)
  }
  const scope = SUITES.filter((suite) =>
    values.suite === undefined ? suite.afterMerge : suite.name === values.suite,
  )
  if (scope.length === 0) {
    throw new Stop(
      2,
      `no suite is named ${values.suite}; the suites are ${SUITES.map((suite) => suite.name).join(', ')}`,
    )
  }
  return { ...values, names: positionals, scope }
}

function namedTests(names: string[], { tests }: Repository): string[] {
  const files = names.map((name) => {
    const full = path.resolve(ROOT, name)
    const file = path.relative(ROOT, isFile(path.relative(ROOT, full)) ? realpathSync(full) : full)
    if (Object.hasOwn(STARTED, file))
      throw new Stop(2, `${name} does not run by itself: ${STARTED[file]} starts it`)
    if (!tests.includes(file)) {
      throw new Stop(
        2,
        `${name} is not a test file; scripts/test without a name runs the tests of a changed file`,
      )
    }
    return file
  })
  return [...new Set(files)]
}

const field = (text: string) => text.replaceAll('\t', '\\t').replaceAll('\n', '\\n')

async function command(args: string[]): Promise<number> {
  const {
    names,
    all,
    list,
    base = 'refs/remotes/origin/main',
    suite,
    scope,
    help: helpOnly,
  } = parse(args)
  if (helpOnly) {
    process.stdout.write(help())
    return 0
  }
  const repository = new Repository()
  if (names.length > 0)
    return (await run(repository, jobsFor(namedTests(names, repository), SUITES))) ? 0 : 1

  const inScope = repository.testsOf(scope)
  if (inScope.length === 0) throw new Stop(1, 'no test file found, so nothing can pass')
  if (all) {
    say(`all ${inScope.length} test files`)
    return (await run(repository, jobsFor(inScope, scope), true)) ? 0 : 1
  }

  const lost = RULES.find(
    ({ tests }) =>
      tests !== 'everything' &&
      tests.length > 0 &&
      !repository.tests.some((test) => matches(test, tests)),
  )
  if (lost)
    throw new Stop(
      1,
      `a row in RULES of scripts/test-suites.ts matches no test file: ${JSON.stringify(lost)}`,
    )
  const { choice, notes, uncovered } = await choose(repository, base, scope)
  const lines = [...choice].sort(([a], [b]) => byCodePoint(a, b))
  const chosen = lines.map(([test]) => test)
  const printed = lines.map(
    ([test, { reason, detail }]) => `${field(test)}\t${reason}\t${field(detail)}\n`,
  )
  await new Promise((resolve) => process.stdout.write(printed.join(''), resolve))
  say(
    `${chosen.length} of ${inScope.length} test files${chosen.length === 0 ? ', the choice is empty' : ''}`,
  )
  notes.forEach(say)
  if (list) return 0
  const passed =
    chosen.length === 0 ||
    (await run(repository, jobsFor(chosen, suite === undefined ? SUITES : scope)))
  return passed && !uncovered ? 0 : 1
}

export async function main(args: string[]): Promise<number> {
  onStop(leave, say)
  try {
    return await command(args)
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    say(error.message)
    return error.code
  }
}

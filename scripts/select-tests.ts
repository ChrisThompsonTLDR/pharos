import { execFileSync } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export type TestMap = {
  docsOnly: string[]
  storeDocs: string[]
  cannotReachApp: string[]
  alwaysRun: string[]
  sharedOnly: string[]
  everyScreen: string[]
  screens: Record<string, { paths: string[]; specs: string[] }>
  shared: string[]
}

export type Choice = 'none' | 'all' | 'list'

export type Selection = {
  event: string
  harness: Choice
  store: 'none' | 'all'
  shell: 'none' | 'all'
  specs: string[]
  reasons: string[]
  sentences: { harness: string; store: string; shell: string }
}

const root = join(import.meta.dirname, '..')

export function loadMap(): TestMap {
  return JSON.parse(readFileSync(join(import.meta.dirname, 'test-map.json'), 'utf8'))
}

export function specFilesOnDisk(): string[] {
  return readdirSync(join(root, 'tests', 'e2e'))
    .filter((name) => name.endsWith('.spec.ts'))
    .sort()
}

/** A pattern without a wildcard names a file or a directory and everything under it. */
export function matches(pattern: string, path: string): boolean {
  if (!/[*]/.test(pattern)) return path === pattern || path.startsWith(`${pattern}/`)
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '@DEEP_DIR@')
    .replace(/\*\*/g, '@DEEP@')
    .replace(/\*/g, '[^/]*')
    .replace(/@DEEP_DIR@/g, '(?:.*/)?')
    .replace(/@DEEP@/g, '.*')
  return new RegExp(`^${source}$`).test(path)
}

const matchesAny = (patterns: string[], path: string) => patterns.some((p) => matches(p, path))

/**
 * Decide what a pull request runs from the paths it changes. A push to main runs everything and
 * reads no diff. Anything the map does not name selects everything, and an empty diff is an error:
 * the selector never answers "run less" because it could not see the change.
 */
export function select(
  event: string,
  changed: string[],
  map: TestMap,
  specFiles: string[],
): Selection {
  const everything = (reason: string, sentences: Selection['sentences']): Selection => ({
    event,
    harness: 'all',
    store: 'all',
    shell: 'all',
    specs: [...specFiles],
    reasons: [reason],
    sentences,
  })
  if (event === 'push') {
    const reason = 'a push to main runs every job'
    const sentence = `runs, because ${reason}`
    return everything(reason, { harness: sentence, store: sentence, shell: sentence })
  }
  if (event !== 'pull_request') {
    throw new Error(`the event ${JSON.stringify(event)} is neither pull_request nor push`)
  }
  if (changed.length === 0) {
    throw new Error('the diff lists no changed file: refusing to run nothing')
  }

  const isDocument = (path: string) => matchesAny(map.docsOnly, path)
  const cannotReach = (path: string) => isDocument(path) || matchesAny(map.cannotReachApp, path)
  const reaching = changed.filter((path) => !cannotReach(path))
  const because = {
    harness: reaching[0],
    store: changed.find((path) => !cannotReach(path) || matchesAny(map.storeDocs, path)),
    shell: changed.find((path) => !isDocument(path)),
  }
  const sentence = (path: string | undefined) =>
    path === undefined
      ? `does not run: none of the ${changed.length} changed files can reach the app`
      : `runs, because of ${path}`
  const sentences = {
    harness: sentence(because.harness),
    store: sentence(because.store),
    shell: sentence(because.shell),
  }
  if (because.harness === undefined) {
    const what = because.shell === undefined ? 'documents' : 'files that cannot reach the app'
    return {
      event,
      harness: 'none',
      store: because.store === undefined ? 'none' : 'all',
      shell: because.shell === undefined ? 'none' : 'all',
      specs: [],
      reasons: [
        because.store === undefined
          ? `only ${what} changed`
          : `only ${what} changed, and the store tests read one of them`,
      ],
      sentences,
    }
  }

  const known = new Set(specFiles)
  const specs = new Set(map.alwaysRun)
  const reasons: string[] = []
  for (const path of reaching) {
    const screens = Object.entries(map.screens).filter(([, screen]) =>
      matchesAny(screen.paths, path),
    )
    if (screens.length > 0) {
      for (const [name, screen] of screens) {
        for (const spec of [...screen.specs, ...map.everyScreen]) specs.add(spec)
        reasons.push(`${path}: the ${name} screen`)
      }
    } else if (/^tests\/e2e\/[^/]+\.spec\.ts$/.test(path)) {
      specs.add(path.slice('tests/e2e/'.length))
      reasons.push(`${path}: a spec file selects itself`)
    } else {
      return everything(
        `${path}: ${matchesAny(map.shared, path) ? 'shared code' : 'not in the map'}`,
        sentences,
      )
    }
  }
  const selected = [...specs].filter((spec) => known.has(spec)).sort()
  const choice: Choice = selected.length === specFiles.length ? 'all' : 'list'
  return {
    event,
    harness: choice,
    store: 'all',
    shell: 'all',
    specs: choice === 'all' ? [...specFiles] : selected,
    reasons,
    sentences,
  }
}

/**
 * The files a pull request brings to main, both names of a renamed one. The base of the pull request
 * is not read: changing it later starts no new run, so a decision against it could stay as skipped
 * tests over app changes that nothing tested.
 */
function changedSinceMain(): string[] {
  const range = 'refs/remotes/origin/main...HEAD'
  return execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', range], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter((name) => name !== '')
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const event = process.env.EVENT_NAME ?? ''
  const changed = event === 'pull_request' ? changedSinceMain() : []
  const selection = select(event, changed, loadMap(), specFilesOnDisk())
  console.log(JSON.stringify({ ...selection, changed }, null, 2))
  console.log(
    selection.harness === 'list'
      ? 'harness=list: the jobs still run the whole suite until E2E_SPEC_FILES is wired; the list is what the map selects'
      : `harness=${selection.harness}`,
  )
  const { harness, store, shell } = selection.sentences
  const lines =
    harness === store && harness === shell
      ? [harness]
      : [`harness: ${harness}`, `store: ${store}`, `shell: ${shell}`]
  console.log(lines.join('\n'))
  const summary = process.env.GITHUB_STEP_SUMMARY
  if (summary !== undefined && summary !== '') {
    appendFileSync(summary, `${lines.join('\n\n')}\n`)
  }
  const out = process.env.GITHUB_OUTPUT
  if (out !== undefined && out !== '') {
    appendFileSync(
      out,
      `harness=${selection.harness}\nstore=${selection.store}\nshell=${selection.shell}\nspecs=${selection.specs.join(' ')}\n`,
    )
  }
}

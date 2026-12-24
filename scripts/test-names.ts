import path from 'node:path'
import { BUILD, EXAMPLES, STARTED, SUITES } from './test-suites.ts'

/** Code whose imports can be traced: by Vitest, and by the search below. */
export const isCode = (file: string) => /\.(ts|tsx|mjs|js|css)$/.test(file)

const answers = new Map<string, boolean>()

/** Does one of the globs match? Node builds each glob again in each call, so the answers are kept. */
export const matches = (file: string, globs: string[]) =>
  globs.some((glob) => {
    const key = `${glob}\n${file}`
    const known = answers.get(key) ?? path.matchesGlob(file, glob)
    answers.set(key, known)
    return known
  })

const TYPE_IMPORT = /^(import|export) type (\{[^}]*\}|\* as \w+|\w+) from .*$/gm
// Whole lines only: a string can hold the same characters, as in 'docs/**' and 'https://'.
const COMMENT = /^\s*(\/\/|\/?\*).*$/gm
const QUOTED = /(?<=(['"`]))[^'"`\s]+?(?=\1)/g
// join(root, 'docs', 'order.txt'), and each list of such words, as in read('docs', 'order.txt')
const JOINED =
  /(\b(?:join|resolve)\([\w.$]+(?:\(\))?,\s*)?((['"`])[^'"`\s]+\3(?:\s*,\s*(['"`])[^'"`\s]+\4)*)/g
const PIECE = /^(\.\.|[^/].*\w|\w)$/
// What an import may leave out.
const ENDINGS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']

function foldersOf(file: string): string[] {
  const folder = path.dirname(file)
  return folder === '.' ? [] : [`${folder}/`, ...foldersOf(folder)]
}

/**
 * The search of the repository's own list. Vitest follows imports only, so this finds the files that code reads or
 * starts by a quoted path, relative to the file itself or to the repository root, and follows imports and such paths in
 * one chain: a test starts a script, and the script imports the changed file.
 */
export class Names {
  #users = new Map<string, Set<string>>()
  #files: Set<string>
  #folders: Set<string>

  constructor(files: string[], texts: [file: string, text: string][]) {
    this.#files = new Set(files)
    this.#folders = new Set(files.flatMap(foldersOf))
    for (const [file, text] of texts) {
      if (EXAMPLES.includes(file)) continue
      // The folder that a configuration names is where its tests are, so not one test there changes the others.
      const isConfig = SUITES.some((suite) => suite.config === file)
      for (const name of this.#named(file, text.replace(COMMENT, '').replace(TYPE_IMPORT, '')))
        if (!(isConfig && name.endsWith('/'))) this.#add(name, file)
    }
    for (const [file, starter] of Object.entries(STARTED)) this.#add(file, starter)
  }

  #add(name: string, user: string) {
    this.#users.set(name, (this.#users.get(name) ?? new Set()).add(user))
  }

  /** The paths that the words of one call make together. Each start counts, because the first word can be a label. */
  #joined(file: string, text: string): string[] {
    return [...text.matchAll(JOINED)].flatMap(([, call, list = '']) => {
      const words = list.split(/\s*,\s*/).map((word) => word.slice(1, -1))
      // A folder counts here without a slash: join(root, 'migrations')
      const whole = call ? [`${words.join('/')}/`] : []
      const starts = words.flatMap((_, first) => {
        let longest: string | undefined
        for (let end = first + 1; end < words.length; end++) {
          if (!words.slice(end - 1, end + 1).every((word) => PIECE.test(word))) break
          const folder = words.slice(first, end).join('/')
          const isFolder = (place: string) => place === './' || this.#folders.has(place)
          if (!this.#places(file, `${folder}/`).some(isFolder)) break
          longest = `${folder}/${words[end]}`
        }
        return longest ?? []
      })
      return [...whole, ...starts]
    })
  }

  #places(file: string, name: string): string[] {
    return [path.normalize(name), path.normalize(path.join(path.dirname(file), name))]
  }

  #named(file: string, text: string): string[] {
    const words = [...text.matchAll(QUOTED)].map(([quoted]) => quoted)
    return [...words, ...this.#joined(file, text)].flatMap((quoted) => {
      const [name = ''] = quoted.split('?')
      if (name.startsWith('/') || !/\w/.test(name) || /\/\.\.?$/.test(name)) return []
      if (name.split('/')[0] === BUILD.folder) return [BUILD.folder]
      const computed = name.indexOf('${')
      const places = this.#places(file, name.slice(0, computed < 0 ? undefined : computed))
      if (computed >= 0) {
        // `scripts/${name}.ts` with 'migrate' somewhere in the same file
        const folder = places.find((place) => /\w\/$/.test(place) && this.#folders.has(place))
        return folder
          ? [...this.#files].filter(
              (known) =>
                known.startsWith(folder) &&
                text.includes(path.basename(known).replace(/\..*$/, '')),
            )
          : []
      }
      const folder = places
        .map((place) => (place.endsWith('/') ? place : `${place}/`))
        .find((place) => this.#folders.has(place))
      const endings = name.startsWith('.') ? ENDINGS : ['']
      return (
        places
          .flatMap((place) => endings.map((ending) => `${place}${ending}`))
          .find((place) => this.#files.has(place)) ?? (name.includes('/') && folder ? folder : [])
      )
    })
  }

  /**
   * The file or folder itself, and everything that uses it, directly or through others. A test that reads every file of
   * a folder uses each of them, but not what these files use.
   */
  reach(start: string): Set<string> {
    const reached = new Set([start])
    for (const file of reached) {
      const built = matches(file, BUILD.from) ? [BUILD.folder] : []
      const folders = file === start ? foldersOf(file) : []
      for (const name of [file, ...folders, ...built])
        for (const user of this.#users.get(name) ?? []) reached.add(user)
    }
    return reached
  }
}

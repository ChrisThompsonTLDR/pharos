import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

export function migrationsOutOfOrder(
  baseFiles: readonly string[],
  addedFiles: readonly string[],
): string[] {
  const added = new Set(addedFiles)
  const existing = baseFiles.filter((name) => !added.has(name)).sort()
  const newest = existing.at(-1)
  if (newest === undefined) {
    return []
  }
  return addedFiles
    .filter((name) => name <= newest)
    .map(
      (name) =>
        `${name} does not sort after ${newest}, the newest migration on the base branch: a store that already ran ${newest} would refuse to start. Rename it with a later timestamp.`,
    )
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' })
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '')
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const base = process.argv[2]
  if (base === undefined || base === '') {
    console.error('usage: node scripts/check-migration-order.ts <base branch>')
    process.exit(1)
  }
  git(['fetch', '--quiet', 'origin', base])
  const baseFiles = lines(git(['ls-tree', '--name-only', `origin/${base}`, 'migrations/']))
  const addedFiles = lines(
    git(['diff', '--name-only', '--diff-filter=A', `origin/${base}...HEAD`, '--', 'migrations/']),
  )
  const problems = migrationsOutOfOrder(baseFiles, addedFiles)
  if (problems.length > 0) {
    console.error(problems.join('\n'))
    process.exit(1)
  }
  console.log(`${addedFiles.length} new migration(s) sort after the newest one on ${base}`)
}

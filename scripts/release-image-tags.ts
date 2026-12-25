import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { versionOfTag } from './set-release-version.ts'

/** The image tags a release may push: the minor version moves only for the highest release of that minor. */
export function imageTags(tag: string, known: string[]): { tags: string[]; newest: string } {
  const version = versionOfTag(tag)
  if (!known.includes(tag)) throw new Error(`${tag} is not among the tags of this checkout`)
  const minor = version.slice(0, version.lastIndexOf('.'))
  const patches = known
    .filter((name) => name.startsWith(`v${minor}.`))
    .map((name) => name.slice(minor.length + 2))
    .filter((patch) => /^(0|[1-9]\d*)$/.test(patch))
    .map(Number)
  const newest = `v${minor}.${Math.max(...patches)}`
  return { tags: newest === tag ? [version, minor] : [version], newest }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const tag = process.argv[2]
  if (!tag) {
    console.error('usage: node scripts/release-image-tags.ts <vX.Y.Z>')
    process.exit(2)
  }
  const known = execFileSync('git', ['tag', '--list'], { encoding: 'utf8' }).split('\n')
  const { tags, newest } = imageTags(tag, known)
  if (newest !== tag) {
    const minor = newest.slice(1, newest.lastIndexOf('.'))
    console.error(`${minor} stays where it is: ${newest} is newer than ${tag}`)
  }
  console.log(tags.join('\n'))
}

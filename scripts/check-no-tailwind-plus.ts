import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

type Manifest = Partial<
  Record<
    'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies',
    Record<string, string>
  >
>
type Lockfile = { packages?: Record<string, unknown> }

const tailwindPlusName = /^(@tailwindplus\/|@tailwindui\/|tailwindplus$|tailwindui$)/
const sections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const

export function findTailwindPlusPackages(manifest: Manifest, lockfile: Lockfile): string[] {
  const names = new Set<string>()
  for (const section of sections) {
    for (const name of Object.keys(manifest[section] ?? {})) names.add(name)
  }
  for (const path of Object.keys(lockfile.packages ?? {})) {
    const marker = 'node_modules/'
    const index = path.lastIndexOf(marker)
    if (index !== -1) names.add(path.slice(index + marker.length))
  }
  return [...names].filter((name) => tailwindPlusName.test(name))
}

function readJson<T>(path: string): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`cannot read ${path}: ${reason}`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const root = resolve(process.argv[2] ?? '.')
  try {
    const manifest = readJson<Manifest>(join(root, 'package.json'))
    const lockfile = readJson<Lockfile>(join(root, 'package-lock.json'))
    const found = findTailwindPlusPackages(manifest, lockfile)
    if (found.length > 0) {
      console.error(`Tailwind Plus packages are not allowed: ${found.join(', ')}`)
      process.exit(1)
    }
    console.log('no Tailwind Plus package found')
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

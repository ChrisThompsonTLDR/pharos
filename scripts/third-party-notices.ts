import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

type LockEntry = { version?: string; dev?: boolean; optional?: boolean }
type Manifest = { name: string; version: string; license?: string; author?: unknown }

// Development packages whose own code still ends up in the built files.
const alsoShipped = ['node_modules/tailwindcss']

const licenseFile = /^(licen[cs]e|copying|notice)([.-].*)?$/i

function authorOf({ author }: Manifest): string {
  if (typeof author === 'string') return author
  return (author as { name?: string } | undefined)?.name ?? 'not stated'
}

/** The license texts of every installed package that a production build can contain. */
export function thirdPartyNotices(root: string): string {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, LockEntry>
  }
  const sections: string[] = []
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === '' || (entry.dev && !alsoShipped.includes(path))) continue
    const folder = join(root, path)
    if (!existsSync(folder)) {
      if (entry.optional) continue
      throw new Error(`${path} is in package-lock.json but is not installed; run npm ci first`)
    }
    const manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as Manifest
    const texts = readdirSync(folder, { withFileTypes: true })
      .filter((file) => file.isFile() && licenseFile.test(file.name))
      .map((file) => readFileSync(join(folder, file.name), 'utf8').trim())
      .sort()
    if (texts.length === 0) {
      const readme = readdirSync(folder).find((name) => /^readme\.md$/i.test(name))
      const section =
        readme === undefined
          ? null
          : /^#+ licen[cs]e\b[\s\S]*/im.exec(readFileSync(join(folder, readme), 'utf8'))
      if (!manifest.license) {
        throw new Error(`${path} has neither a license file nor a license field`)
      }
      texts.push(
        `The package carries no license file. Its package.json states the license ${manifest.license}. Author: ${authorOf(manifest)}.`,
        ...(section === null ? [] : [`From its README:\n\n${section[0].trim()}`]),
      )
    }
    sections.push(
      `${manifest.name} ${manifest.version} (${manifest.license ?? 'see the text'})\n\n${texts.join('\n\n')}`,
    )
  }
  const line = `\n\n${'-'.repeat(80)}\n\n`
  return `Pharos contains code of the packages below, under their own licenses.${line}${[...new Set(sections)].sort().join(line)}\n`
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const output = process.argv[2]
  if (!output) {
    console.error('usage: node scripts/third-party-notices.ts <output-file>')
    process.exit(2)
  }
  const notices = thirdPartyNotices(resolve(import.meta.dirname, '..'))
  writeFileSync(output, notices)
  console.log(`wrote the third-party notices to ${output}`)
}

import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const tagPattern = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/

export function versionOfTag(tag: string): string {
  const match = tagPattern.exec(tag)
  if (!match) {
    throw new Error(`${JSON.stringify(tag)} is not a release tag of the form vX.Y.Z`)
  }
  return match[1] as string
}

type Json = { version?: string; packages?: { ''?: { version?: string } } }

function readJson(dir: string, name: string): Json {
  return JSON.parse(readFileSync(join(dir, name), 'utf8'))
}

function writeJson(dir: string, name: string, value: Json) {
  writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`)
}

export function setVersion(dir: string, tag: string): string {
  const version = versionOfTag(tag)
  const manifest = readJson(dir, 'package.json')
  const lock = readJson(dir, 'package-lock.json')
  manifest.version = version
  lock.version = version
  if (lock.packages?.['']) {
    lock.packages[''].version = version
  }
  writeJson(dir, 'package.json', manifest)
  writeJson(dir, 'package-lock.json', lock)
  return version
}

export function assertVersion(dir: string, tag: string): void {
  const version = versionOfTag(tag)
  const found: [string, string | undefined][] = [
    ['package.json', readJson(dir, 'package.json').version],
    ['package-lock.json', readJson(dir, 'package-lock.json').version],
    ['package-lock.json packages[""]', readJson(dir, 'package-lock.json').packages?.['']?.version],
  ]
  for (const [file, value] of found) {
    if (value !== version) {
      throw new Error(`${file} says ${value}, but the release tag ${tag} needs ${version}`)
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [command, tag] = process.argv.slice(2)
  if ((command !== 'set' && command !== 'check') || !tag) {
    console.error('usage: node scripts/set-release-version.ts set|check <vX.Y.Z>')
    process.exit(2)
  }
  const dir = resolve(import.meta.dirname, '..')
  if (command === 'set') {
    console.log(`package.json is now version ${setVersion(dir, tag)}`)
  } else {
    assertVersion(dir, tag)
    console.log(`package.json and package-lock.json carry ${versionOfTag(tag)}`)
  }
}

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const oldPrefix = 'DBOS_UI_'
const allowed = [
  'src/server/legacyEnv.ts',
  'src/server/legacyEnv.test.ts',
  'scripts/no-old-env-names.test.ts',
  'scripts/verify-upgrade.sh',
  'docs/operations.md',
  'docs/spec14/',
  'docs/research/',
]

describe('renamed environment variables', () => {
  it('no tracked file outside the allow-list uses a DBOS_UI_ variable name', () => {
    const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
      .split('\0')
      .filter((file) => file !== '' && !allowed.some((entry) => file.startsWith(entry)))
    const offenders = files.filter((file) => {
      try {
        return readFileSync(file, 'utf8').includes(oldPrefix)
      } catch {
        return false
      }
    })
    expect(offenders).toEqual([])
  })
})

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const directory = join(import.meta.dirname, '..', '.github', 'workflows')

describe('the actions the GitHub workflows use', () => {
  const lines = readdirSync(directory).flatMap((file) =>
    readFileSync(join(directory, file), 'utf8')
      .split('\n')
      .filter((line) => /^\s*(?:-\s+)?uses:/.test(line)),
  )

  it('are pinned by a 40-character commit sha with the version in a comment, or are in this repository', () => {
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      expect(line).toMatch(/uses: (?:\.\/\S+$|\S+@[0-9a-f]{40}\s+# v\d+\.\d+\.\d+$)/)
    }
  })
})

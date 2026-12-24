import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const directory = join(import.meta.dirname, '..', '..', 'migrations')

describe('the store migrations', () => {
  const names = readdirSync(directory).filter((name) => name.endsWith('.sql'))
  const stamps = names.map((name) => {
    const found = /^(\d{13})_[a-z0-9-]+\.sql$/.exec(name)
    if (found === null) {
      throw new Error(`${name} is not named <13 digit timestamp>_<words>.sql`)
    }
    return Number(found[1])
  })

  it('have unique timestamp prefixes, so a store that ran one never meets a tie in the order check', () => {
    const duplicated = stamps.filter((stamp, i) => stamps.indexOf(stamp) !== i)
    expect(duplicated).toEqual([])
  })
})

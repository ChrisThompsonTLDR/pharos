import { describe, expect, it } from 'vitest'
import { supportedSchemaVersions } from '../src/server/dbos/window'
import { manifest, pickAuthFixture } from '../tests/harness/config'

const spec = (id: string, schemaVersion: number) => ({ id, schemaVersion })

describe('the fixture the auth project runs against', () => {
  it('is the newest one inside the supported schema window, not a newer one outside it', () => {
    const fixtures = [
      spec('old', supportedSchemaVersions.min - 1),
      spec('oldest', supportedSchemaVersions.min),
      spec('newest', supportedSchemaVersions.max),
      spec('newer', supportedSchemaVersions.max + 1),
    ]
    expect(pickAuthFixture(fixtures).id).toBe('newest')
  })

  it('ignores an older unsupported fixture listed last', () => {
    expect(pickAuthFixture([spec('v132', 132), spec('v108', 108)]).id).toBe('v132')
  })

  it('fails loudly when no fixture is inside the window', () => {
    expect(() =>
      pickAuthFixture([spec('v108', 108), spec('newer', supportedSchemaVersions.max + 1)]),
    ).toThrow('no fixture inside the supported schema window')
  })

  it('has a fixture at the newest supported schema in the real versions.json', () => {
    expect(pickAuthFixture(manifest.fixtures).schemaVersion).toBe(supportedSchemaVersions.max)
  })
})

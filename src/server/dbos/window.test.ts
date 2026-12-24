import { describe, expect, it } from 'vitest'
import {
  postgresMajorSupported,
  schemaVersionSupported,
  unsupportedPostgresVersionMessage,
  unsupportedSchemaVersionMessage,
} from './window'

describe('the schema window', () => {
  it.each([
    [124, false],
    [125, true],
    [132, true],
    [136, true],
    [142, true],
    [143, false],
    [108, false],
  ])('schema %i supported: %s', (version, expected) => {
    expect(schemaVersionSupported(version)).toBe(expected)
  })

  it('words the refusal with the version and the window', () => {
    expect(unsupportedSchemaVersionMessage(108)).toBe(
      'unsupported schema version 108 (supported 125 to 142)',
    )
  })
})

describe('the Postgres window', () => {
  it.each([
    [13, false],
    [14, false],
    [15, true],
    [17, true],
    [19, true],
    [20, false],
  ])('Postgres %i supported: %s', (major, expected) => {
    expect(postgresMajorSupported(major)).toBe(expected)
  })

  it('words the refusal with the version and the range', () => {
    expect(unsupportedPostgresVersionMessage('14.25')).toBe(
      'unsupported Postgres version 14.25 (supported 15 to 19)',
    )
  })
})

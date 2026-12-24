import { describe, expect, it } from 'vitest'
import { describePayload } from './payload'

describe('describePayload', () => {
  it('has no part when the column is null', () => {
    expect(describePayload({ serialization: 'js_superjson', bytes: null, text: null })).toEqual({
      kind: 'absent',
    })
  })

  it.each(['js_superjson', 'portable_json'])(
    'returns the text of a %s payload',
    (serialization) => {
      expect(describePayload({ serialization, bytes: 7, text: '{"a":1}' })).toEqual({
        kind: 'json',
        serialization,
        bytes: 7,
        text: '{"a":1}',
      })
    },
  )

  it('reports a JSON payload whose text was withheld as large, with its size', () => {
    expect(describePayload({ serialization: 'portable_json', bytes: 300_000, text: null })).toEqual(
      { kind: 'large', serialization: 'portable_json', bytes: 300_000 },
    )
  })

  it('reports a pickle by its size and never carries its text', () => {
    const part = describePayload({ serialization: 'py_pickle', bytes: 24, text: 'gASVBQ==' })
    expect(part).toEqual({ kind: 'pickled', bytes: 24 })
    expect(JSON.stringify(part)).not.toContain('gASV')
  })

  it.each([
    ['yaml_v2', 'yaml_v2'],
    [null, null],
  ])('reports the format %s by name and size without content', (serialization, format) => {
    const part = describePayload({ serialization, bytes: 12, text: 'secret-looking text' })
    expect(part).toEqual({ kind: 'unknown', format, bytes: 12 })
    expect(JSON.stringify(part)).not.toContain('secret-looking')
  })

  it('refuses text that came without its size', () => {
    expect(() =>
      describePayload({ serialization: 'js_superjson', bytes: null, text: 'x' }),
    ).toThrow(/size/)
  })
})

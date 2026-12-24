import { describe, expect, it } from 'vitest'
import { describeError } from './errorView'

describe('describing a stored error', () => {
  it('shows nothing when no error is stored', () => {
    expect(describeError({ error: null, errorBytes: null, serialization: 'js_superjson' })).toEqual(
      { kind: 'none' },
    )
  })

  it('reads the message of a TypeScript error from its superjson wrapper', () => {
    const stored = JSON.stringify({ json: { name: 'Error', message: 'card declined' } })
    expect(
      describeError({ error: stored, errorBytes: stored.length, serialization: 'js_superjson' }),
    ).toEqual({ kind: 'message', name: 'Error', message: 'card declined' })
  })

  it('reads the message of a portable error', () => {
    const stored = JSON.stringify({ name: 'ValueError', message: 'bad input', code: 3 })
    expect(
      describeError({ error: stored, errorBytes: stored.length, serialization: 'portable_json' }),
    ).toEqual({ kind: 'message', name: 'ValueError', message: 'bad input' })
  })

  it('never decodes a pickled error and states its size', () => {
    expect(describeError({ error: 'gASVBQ==', errorBytes: 8, serialization: 'py_pickle' })).toEqual(
      { kind: 'pickled', bytes: 8 },
    )
  })

  it('shows the stored text as it is when the format is not recorded', () => {
    expect(describeError({ error: 'boom', errorBytes: 4, serialization: null })).toEqual({
      kind: 'text',
      text: 'boom',
    })
  })

  it('shows the stored text as it is when a JSON error has no message', () => {
    expect(
      describeError({ error: '{"code":7}', errorBytes: 10, serialization: 'portable_json' }),
    ).toEqual({ kind: 'text', text: '{"code":7}' })
  })

  it('shows the stored text as it is when the JSON cannot be parsed', () => {
    expect(
      describeError({ error: 'not json', errorBytes: 8, serialization: 'js_superjson' }),
    ).toEqual({ kind: 'text', text: 'not json' })
  })

  it('fails loudly when an error comes without its size', () => {
    expect(() =>
      describeError({ error: 'boom', errorBytes: null, serialization: 'py_pickle' }),
    ).toThrow('without its size')
  })

  it('says the error was not loaded when it is over the inline limit', () => {
    expect(
      describeError({ error: null, errorBytes: 300_000, serialization: 'js_superjson' }),
    ).toEqual({ kind: 'too-large', bytes: 300_000 })
  })
})

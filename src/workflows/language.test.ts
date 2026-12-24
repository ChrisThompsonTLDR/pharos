import { describe, expect, it } from 'vitest'
import { languageOf } from './language'

describe('the application language', () => {
  it('is Python only for the pickle format', () => {
    expect(languageOf('py_pickle')).toEqual({ known: true, name: 'Python' })
  })

  it('is TypeScript only for the TypeScript default format', () => {
    expect(languageOf('js_superjson')).toEqual({ known: true, name: 'TypeScript' })
  })

  it.each([
    ['the portable format, which either language writes', 'portable_json'],
    ['no recorded format', null],
    ['an empty format', ''],
    ['a format this app does not know', 'something_new'],
    ['a different case of a known name', 'PY_PICKLE'],
  ])('is unknown for %s', (_label, serialization) => {
    expect(languageOf(serialization)).toEqual({ known: false })
  })
})

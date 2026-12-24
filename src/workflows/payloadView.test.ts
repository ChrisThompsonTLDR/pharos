import { describe, expect, it } from 'vitest'
import { emptyOutputWords, prettyJson, viewJsonPayload } from './payloadView'

describe('prettyJson', () => {
  it('indents nested values by two spaces', () => {
    expect(prettyJson('{"a":[1,{"b":null}],"c":"d"}')).toBe(
      '{\n  "a": [\n    1,\n    {\n      "b": null\n    }\n  ],\n  "c": "d"\n}',
    )
  })

  it('keeps empty objects and arrays on one line', () => {
    expect(prettyJson('{"a":[],"b":{}}')).toBe('{\n  "a": [],\n  "b": {}\n}')
  })

  it('keeps every number exactly as stored, however large or precise', () => {
    const stored = '[12345678901234567890,1.10,1e400,-0.0]'
    expect(prettyJson(stored)).toBe('[\n  12345678901234567890,\n  1.10,\n  1e400,\n  -0.0\n]')
  })

  it('does not treat brackets, commas or colons inside strings as structure', () => {
    const stored = '{"k, :[":"v ] } \\" , {"}'
    expect(JSON.parse(prettyJson(stored))).toEqual(JSON.parse(stored))
    expect(prettyJson(stored)).toBe('{\n  "k, :[": "v ] } \\" , {"\n}')
  })

  it('formats a bare scalar', () => {
    expect(prettyJson(' 42 ')).toBe('42')
    expect(prettyJson('"x"')).toBe('"x"')
  })

  it('throws on text that is not JSON', () => {
    expect(() => prettyJson('{"a":')).toThrow(SyntaxError)
    expect(() => prettyJson('')).toThrow(SyntaxError)
  })
})

describe('viewJsonPayload', () => {
  it('shows the value of a TypeScript default payload and its type information apart', () => {
    const stored = JSON.stringify({
      json: [{ when: '2026-11-01T12:30:00.000Z' }],
      meta: { values: { '0.when': ['Date'] } },
      __dbos_serializer: 'superjson',
    })
    expect(viewJsonPayload('js_superjson', stored)).toEqual({
      kind: 'value',
      formatted: '[\n  {\n    "when": "2026-11-01T12:30:00.000Z"\n  }\n]',
      notes: '{\n  "values": {\n    "0.when": [\n      "Date"\n    ]\n  }\n}',
    })
  })

  it('has no notes when a TypeScript default payload has no type information', () => {
    const stored = '{"json":{"n":1},"__dbos_serializer":"superjson"}'
    expect(viewJsonPayload('js_superjson', stored)).toEqual({
      kind: 'value',
      formatted: '{\n  "n": 1\n}',
      notes: null,
    })
  })

  it('shows a portable payload whole', () => {
    expect(viewJsonPayload('portable_json', '{"positionalArgs":[1],"namedArgs":{}}')).toEqual({
      kind: 'value',
      formatted: '{\n  "positionalArgs": [\n    1\n  ],\n  "namedArgs": {}\n}',
      notes: null,
    })
  })

  it.each([
    ['portable_json', '{"a":'],
    ['js_superjson', '{"a":'],
    ['js_superjson', '[1]'],
    ['js_superjson', '{"meta":{}}'],
    ['js_superjson', '{"json":1}'],
  ])(
    'reports a %s payload that does not have its format, keeping the text for display: %s',
    (serialization, text) => {
      const view = viewJsonPayload(serialization, text)
      expect(view.kind).toBe('invalid')
      if (view.kind === 'invalid') {
        expect(view.text).toBe(text)
        expect(view.reason.length).toBeGreaterThan(0)
      }
    },
  )

  it('keeps markup as plain text in the output', () => {
    const view = viewJsonPayload('portable_json', '{"x":"<img src=x onerror=alert(1)>"}')
    expect(view).toEqual({
      kind: 'value',
      formatted: '{\n  "x": "<img src=x onerror=alert(1)>"\n}',
      notes: null,
    })
  })
})

describe('emptyOutputWords', () => {
  it.each([
    ['PENDING', 'No output yet'],
    ['ENQUEUED', 'No output yet'],
    ['DELAYED', 'No output yet'],
    ['SUSPENDED', 'No output yet'],
    ['ERROR', 'No output: the workflow failed'],
    ['MAX_RECOVERY_ATTEMPTS_EXCEEDED', 'No output: the workflow failed'],
    ['CANCELLED', 'No output: the workflow was canceled'],
    ['SUCCESS', 'No output is stored'],
  ])('says what a missing output means for %s', (status, words) => {
    expect(emptyOutputWords(status)).toContain(words)
  })
})

describe('viewJsonPayload on payloads too deep or too large to format', () => {
  const deep = (levels: number) => '['.repeat(levels) + ']'.repeat(levels)

  it('returns at once, without throwing, for 100,000 levels of nesting', () => {
    const text = deep(100_000)
    const started = performance.now()
    const view = viewJsonPayload('portable_json', text)
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(view).toEqual({
      kind: 'unformatted',
      reason: expect.stringContaining('nested too deeply'),
      text,
    })
  })

  it('does not blow up a 40 KB payload that is 20,000 levels deep', () => {
    expect(
      viewJsonPayload('js_superjson', `{"json":${deep(20_000)},"__dbos_serializer":"superjson"}`)
        .kind,
    ).toBe('unformatted')
  })

  it('formats nesting up to the bound and refuses one level more', () => {
    expect(viewJsonPayload('portable_json', deep(64)).kind).toBe('value')
    expect(viewJsonPayload('portable_json', deep(65)).kind).toBe('unformatted')
  })

  it('does not count brackets inside strings as nesting', () => {
    const text = JSON.stringify({ s: '['.repeat(500) })
    expect(viewJsonPayload('portable_json', text).kind).toBe('value')
  })

  it('shows text over 1 MiB as stored, with a notice, without formatting it', () => {
    const text = `["${'x'.repeat(2_000_000)}"]`
    const started = performance.now()
    const view = viewJsonPayload('portable_json', text)
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(view).toEqual({
      kind: 'unformatted',
      reason: expect.stringContaining('over 1 MiB'),
      text,
    })
  })

  it('shows the stored text when the formatted text would be far larger than the stored text', () => {
    const text = `${'['.repeat(60)}${'1,'.repeat(400_000)}1${']'.repeat(60)}`
    expect(text.length).toBeLessThan(1_048_576)
    const view = viewJsonPayload('portable_json', text)
    expect(view.kind).toBe('unformatted')
    if (view.kind === 'unformatted') {
      expect(view.reason).toContain('too large to format')
      expect(view.text).toBe(text)
    }
  })

  it('still formats an ordinary large flat payload', () => {
    const text = JSON.stringify(Array.from({ length: 50_000 }, (_, i) => i))
    expect(viewJsonPayload('portable_json', text).kind).toBe('value')
  })
})

describe('viewJsonPayload on stored text that is not valid JSON', () => {
  it.each(['["abc', '"abc', '{"a":"b', '["\\', '{"key', '[1,"two'])(
    'returns at once and calls %s invalid instead of looping forever',
    (text) => {
      expect(viewJsonPayload('portable_json', text)).toEqual({
        kind: 'invalid',
        reason: 'The stored text is not valid JSON.',
        text,
      })
      expect(viewJsonPayload('js_superjson', text).kind).toBe('invalid')
    },
  )
})

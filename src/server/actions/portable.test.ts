import { describe, expect, it } from 'vitest'
import {
  maxPortableChars,
  namedArgumentsNote,
  PortableJsonError,
  parsePortableArguments,
  parsePortableContext,
  parsePortableMessage,
  scheduleContextNote,
} from './portable'

function failure(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof PortableJsonError) {
      return error.message
    }
    throw error
  }
  throw new Error('the parser accepted text it should have refused')
}

describe('the arguments of an enqueue', () => {
  it('takes a JSON array as the positional arguments', () => {
    expect(parsePortableArguments('[1, "two", {"three": [3]}, null, true]')).toEqual({
      positional: [1, 'two', { three: [3] }, null, true],
      named: undefined,
    })
  })

  it('takes an empty array as no arguments', () => {
    expect(parsePortableArguments(' [] ')).toEqual({ positional: [], named: undefined })
  })

  it('takes a JSON object as the named arguments, with no positional ones', () => {
    expect(parsePortableArguments('{"order": 7, "note": "rush"}')).toEqual({
      positional: [],
      named: { order: 7, note: 'rush' },
    })
  })

  it('says what is wrong with text that is not JSON, naming the arguments', () => {
    expect(failure(() => parsePortableArguments('[1, 2'))).toMatch(
      /^The arguments are not valid JSON: /,
    )
  })

  it('refuses a single value that is neither an array nor an object, and shows how to wrap it', () => {
    expect(failure(() => parsePortableArguments('7'))).toBe(
      'The arguments must be a JSON array of positional arguments such as [7], or a JSON object of named arguments; a single value has to be wrapped in [ ].',
    )
    expect(failure(() => parsePortableArguments('"x"'))).toContain('wrapped in [ ]')
    expect(failure(() => parsePortableArguments('null'))).toContain('wrapped in [ ]')
  })

  it('refuses empty text', () => {
    expect(failure(() => parsePortableArguments(''))).toBe(
      'The arguments are empty. Type a JSON array such as [] or [1, "two"].',
    )
    expect(failure(() => parsePortableArguments('   '))).toContain('empty')
  })

  it('refuses a whole number a double cannot hold, so it is never rounded on the way', () => {
    expect(failure(() => parsePortableArguments('[12345678901234567890]'))).toBe(
      'The arguments hold a number that is too large to keep exactly, so it would be rounded; send it as a string instead.',
    )
    expect(failure(() => parsePortableArguments('{"id": 9007199254740993}'))).toContain(
      'too large to keep exactly',
    )
    expect(parsePortableArguments('[9007199254740991]').positional).toEqual([9007199254740991])
  })

  it('refuses a number that overflows to infinity', () => {
    expect(failure(() => parsePortableArguments('[1e999]'))).toContain('too large')
  })

  it('refuses text over the size limit without parsing it', () => {
    const big = `["${'x'.repeat(maxPortableChars)}"]`
    expect(failure(() => parsePortableArguments(big))).toContain('longer than')
  })
})

describe('the message of a send', () => {
  it.each([
    ['"hello"', 'hello'],
    ['{"approved": true}', { approved: true }],
    ['[1, 2]', [1, 2]],
    ['42', 42],
    ['null', null],
    ['false', false],
  ])('accepts any JSON value: %s', (text, value) => {
    expect(parsePortableMessage(text)).toEqual(value)
  })

  it('refuses text that is not JSON and says a word needs quotes', () => {
    const message = failure(() => parsePortableMessage('approved'))
    expect(message).toMatch(/^The message is not valid JSON: /)
    expect(message).toContain('quotes')
  })

  it('refuses empty text', () => {
    expect(failure(() => parsePortableMessage(''))).toBe(
      'The message is empty. Type a JSON value such as "hello" or {"ok": true}.',
    )
  })

  it('refuses an unsafe whole number', () => {
    expect(failure(() => parsePortableMessage('12345678901234567890'))).toBe(
      'The message holds a number that is too large to keep exactly, so it would be rounded; send it as a string instead.',
    )
  })
})

describe('the context of a schedule', () => {
  it('takes any JSON value, an object included', () => {
    expect(parsePortableContext('{"audience": "ops", "n": [1, 2]}')).toEqual({
      audience: 'ops',
      n: [1, 2],
    })
    expect(parsePortableContext('null')).toBeNull()
    expect(parsePortableContext('"ops"')).toBe('ops')
  })

  it('refuses empty text, invalid JSON and a number that would be rounded, naming the context', () => {
    expect(failure(() => parsePortableContext(' '))).toBe(
      'The context is empty. Type a JSON value such as {"audience": "ops"} or null.',
    )
    expect(failure(() => parsePortableContext('ops'))).toMatch(/^The context is not valid JSON: /)
    expect(failure(() => parsePortableContext('{"id": 12345678901234567890}'))).toContain(
      'The context holds a number that is too large to keep exactly',
    )
  })

  it('says a schedule has no named arguments', () => {
    expect(scheduleContextNote).toContain('named arguments do not exist here')
  })
})

describe('the note about named arguments', () => {
  it('says a TypeScript workflow ignores them and how to pass one object', () => {
    expect(namedArgumentsNote).toContain('TypeScript workflow ignores named arguments')
    expect(namedArgumentsNote).toContain('[{...}]')
  })
})

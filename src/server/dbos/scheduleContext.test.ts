import { describe, expect, it } from 'vitest'
import { classifyContext } from './scheduleContext'

const pickle = Buffer.from([0x80, 0x04, 0x95, 0x10, 0, 0, 0]).toString('base64')

describe('classifyContext', () => {
  it('recognizes the base64 text of a pickle by its protocol header', () => {
    expect(
      classifyContext({ head: pickle.slice(0, 2), marker: false, bytes: pickle.length }),
    ).toEqual({ format: 'pickle', bytes: pickle.length })
  })

  it('recognizes the superjson envelope the TypeScript SDK writes', () => {
    expect(classifyContext({ head: '{"json":', marker: true, bytes: 61 })).toEqual({
      format: 'superjson',
      bytes: 61,
    })
  })

  it('does not call an object superjson without the json key first', () => {
    expect(classifyContext({ head: '{"a":1,"', marker: true, bytes: 61 })).toEqual({
      format: 'json',
      bytes: 61,
    })
  })

  it.each([
    ['{"', 'an object'],
    ['[1', 'an array'],
    ['"a', 'a string'],
    ['42', 'a number'],
    ['-1', 'a negative number'],
    ['tr', 'true'],
    ['fa', 'false'],
    ['nu', 'null'],
  ])('recognizes plain JSON text starting %s (%s)', (head) => {
    expect(classifyContext({ head, marker: false, bytes: 9 })).toEqual({ format: 'json', bytes: 9 })
  })

  it('labels text that is neither as unrecognized instead of guessing', () => {
    expect(classifyContext({ head: 'zz', marker: false, bytes: 5 })).toEqual({
      format: 'unrecognized',
      bytes: 5,
    })
  })

  it('labels an empty context as empty', () => {
    expect(classifyContext({ head: '', marker: false, bytes: 0 })).toEqual({
      format: 'empty',
      bytes: 0,
    })
  })

  it('never returns any of the text it was given', () => {
    const result = classifyContext({ head: 'gA', marker: false, bytes: 12 })
    expect(Object.keys(result).sort()).toEqual(['bytes', 'format'])
  })
})

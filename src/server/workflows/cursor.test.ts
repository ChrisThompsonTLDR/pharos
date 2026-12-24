import { describe, expect, it } from 'vitest'
import { formatCursor, InvalidCursorError, parseCursor } from './cursor'

describe('the page position in the address', () => {
  it('round-trips, including ids that hold a colon', () => {
    for (const workflowId of ['plain', 'a:b:c', 'with space', 'wf-日本']) {
      const cursor = { createdAt: 1_800_000_000_000, workflowId }
      expect(parseCursor(formatCursor(cursor))).toEqual(cursor)
    }
  })

  it.each([
    '',
    'abc',
    '123',
    '123:',
    ':abc',
    '-1:abc',
    '1.5:abc',
    '01:abc',
    '99999999999999999999:abc',
    '1:a\u0000b',
  ])('refuses %j', (value) => {
    expect(() => parseCursor(value)).toThrow(InvalidCursorError)
  })
})

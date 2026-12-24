import { describe, expect, it } from 'vitest'
import { AuditQueryError, auditPageSize, formatAuditCursor, parseAuditQuery } from './query'

const parse = (query: string) => parseAuditQuery(new URLSearchParams(query))

describe('the audit log query', () => {
  it('pages 100 at a time', () => {
    expect(auditPageSize).toBe(100)
  })

  it('has no filter by default', () => {
    expect(parse('')).toEqual({
      filters: { actor: null, actorId: null, action: null, from: null, to: null, parent: null },
      after: null,
    })
  })

  it('reads the actor, action, time range and parent', () => {
    const { filters } = parse(
      'actor=oscar&actorId=4&action=cancel&from=2026-11-20T08:30:00%2B02:00&to=2026-11-21T00:00Z&parent=12',
    )
    expect(filters).toEqual({
      actor: 'oscar',
      actorId: '4',
      action: 'cancel',
      from: '2026-11-20T06:30:00.000Z',
      to: '2026-11-21T00:00:00.000Z',
      parent: '12',
    })
  })

  it.each([
    'from=2026-11-20',
    'from=yesterday',
    'to=2026-11-20T08:30',
    'from=2026-13-40T08:30Z',
    'from=2026-11-21T00:00Z&to=2026-11-20T00:00Z',
    'actor=',
    'actor=a%00b',
    `action=${'x'.repeat(201)}`,
    'parent=abc',
    'parent=0',
    'parent=9223372036854775808',
    'actorId=99999999999999999999',
    'actorId=0',
    'from=2026-02-31T00:00Z',
    'to=2026-04-31T00:00Z',
    'from=0000-01-01T00:00Z',
    'from=2026-11-20T24:00Z',
    'from=2026-11-20T08:61Z',
    'from=2026-11-20T08:30+25:00',
    'after=2026-02-30T08:30:00.000000Z_5',
    'after=2026-11-20T08:30:00.000000Z_9223372036854775808',
    'actor=a&actor=b',
    'limit=5',
    'offset=100',
    'after=100',
    'after=2026-11-20T08:30:00Z_5',
    'after=2026-13-40T08:30:00.000000Z_5',
  ])('refuses %s', (query) => {
    expect(() => parse(query)).toThrow(AuditQueryError)
  })

  it('accepts a real leap day and the largest id', () => {
    expect(parse('from=2028-02-29T00:00Z&parent=9223372036854775807').filters.parent).toBe(
      '9223372036854775807',
    )
  })

  it('round-trips the cursor it gives', () => {
    const cursor = { occurredAt: '2026-11-20T08:30:00.123456Z', id: '42' }
    expect(parse(`after=${formatAuditCursor(cursor)}`).after).toEqual(cursor)
  })
})

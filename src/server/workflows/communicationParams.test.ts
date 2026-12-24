import { describe, expect, it } from 'vitest'
import {
  formatHistoryPosition,
  formatNotificationPosition,
  InvalidCommunicationParamError,
  maxKeyLength,
  parseCommunicationQuery,
  parseValueTarget,
} from './communicationParams'

const query = (params: Record<string, string>) =>
  parseCommunicationQuery(new URLSearchParams(params))
const target = (params: Record<string, string>) => parseValueTarget(new URLSearchParams(params))

describe('the events and streams query', () => {
  it('is the first read when no section is named', () => {
    expect(query({ id: 'wf' })).toEqual({ kind: 'first' })
  })

  it('reads a page after an event or stream key, which may hold colons', () => {
    expect(query({ section: 'events', after: 'a:b' })).toEqual({
      kind: 'more',
      request: { section: 'events', after: 'a:b' },
    })
    expect(query({ section: 'streams' })).toEqual({
      kind: 'more',
      request: { section: 'streams', after: null },
    })
  })

  it('round-trips a history position whose key holds colons', () => {
    const position = { step: 12, key: 'stage:one' }
    expect(query({ section: 'history', after: formatHistoryPosition(position) })).toEqual({
      kind: 'more',
      request: { section: 'history', after: position },
    })
  })

  it('round-trips a notification position', () => {
    const position = { createdAt: 1_700_000_000_000, id: 'a:b-c' }
    expect(
      query({ section: 'notifications', after: formatNotificationPosition(position) }),
    ).toEqual({
      kind: 'more',
      request: { section: 'notifications', after: position },
    })
  })

  it('starts stream values before offset 0 and continues after a given offset', () => {
    expect(query({ section: 'stream-values', key: 'audit' })).toEqual({
      kind: 'stream-values',
      key: 'audit',
      after: -1,
    })
    expect(query({ section: 'stream-values', key: 'audit', after: '199' })).toEqual({
      kind: 'stream-values',
      key: 'audit',
      after: 199,
    })
  })

  it.each([
    { section: 'nope' },
    { section: 'history', after: 'stage' },
    { section: 'history', after: '-1:stage' },
    { section: 'history', after: '01:stage' },
    { section: 'history', after: '99999999999:stage' },
    { section: 'notifications', after: '12' },
    { section: 'notifications', after: 'x:id' },
    { section: 'stream-values' },
    { section: 'stream-values', key: 'a', after: '-1' },
    { section: 'stream-values', key: 'a', after: '1.5' },
    { section: 'stream-values', key: 'a', after: '99999999999' },
    { section: 'events', after: 'k'.repeat(maxKeyLength + 1) },
  ] as Record<string, string>[])('refuses %j', (params) => {
    expect(() => query(params)).toThrow(InvalidCommunicationParamError)
  })
})

describe('the value to load', () => {
  it('names each kind of value by its place', () => {
    expect(target({ kind: 'event', key: 'stage' })).toEqual({ kind: 'event', key: 'stage' })
    expect(target({ kind: 'history', step: '3', key: 'stage' })).toEqual({
      kind: 'history',
      step: 3,
      key: 'stage',
    })
    expect(target({ kind: 'stream', key: 'audit', offset: '0' })).toEqual({
      kind: 'stream',
      key: 'audit',
      offset: 0,
    })
    expect(target({ kind: 'notification', message: 'm-1' })).toEqual({
      kind: 'notification',
      id: 'm-1',
    })
  })

  it.each([
    {},
    { kind: 'other' },
    { kind: 'event' },
    { kind: 'history', key: 'a' },
    { kind: 'history', step: '-2', key: 'a' },
    { kind: 'stream', key: 'a', offset: 'x' },
    { kind: 'notification' },
  ] as Record<string, string>[])('refuses %j', (params) => {
    expect(() => target(params)).toThrow(InvalidCommunicationParamError)
  })
})

describe('a NUL character, which Postgres text cannot hold', () => {
  it.each([
    { section: 'events', after: 'a\u0000b' },
    { section: 'streams', after: 'a\u0000b' },
    { section: 'history', after: '1:a\u0000b' },
    { section: 'notifications', after: '1700000000000:a\u0000b' },
    { section: 'stream-values', key: 'a\u0000b' },
  ] as Record<string, string>[])(
    'is refused as a bad parameter in %j, not sent to the database',
    (params) => {
      expect(() => query(params)).toThrow(InvalidCommunicationParamError)
    },
  )

  it.each([
    { kind: 'event', key: 'a\u0000b' },
    { kind: 'history', step: '1', key: 'a\u0000b' },
    { kind: 'stream', key: 'a\u0000b', offset: '0' },
    { kind: 'notification', message: 'a\u0000b' },
  ] as Record<string, string>[])('is refused in the value target %j', (params) => {
    expect(() => target(params)).toThrow(InvalidCommunicationParamError)
  })

  it('refuses a notification position whose id is longer than a key may be', () => {
    expect(() =>
      query({ section: 'notifications', after: `1:${'x'.repeat(maxKeyLength + 1)}` }),
    ).toThrow(InvalidCommunicationParamError)
  })
})

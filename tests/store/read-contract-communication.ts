import { expect } from 'vitest'
import type { PayloadPart } from '../../src/server/dbos/payload'
import type { Check } from './read-contract-context'
import {
  type CommEvent,
  type CommHistory,
  type CommNotification,
  type CommStream,
  closedMarker,
  communicationPage,
  inlineLimit,
  loadCeiling,
  pageBudgetBytes,
  type Val,
} from './read-contract-data'

const jsonFormats = ['js_superjson', 'portable_json']

function eligible(v: Val): boolean {
  return v.serialization !== null && jsonFormats.includes(v.serialization) && v.bytes <= inlineLimit
}

function partsOf(values: readonly Val[]): PayloadPart[] {
  let running = 0
  return values.map((v): PayloadPart => {
    if (v.serialization === 'py_pickle') {
      return { kind: 'pickled', bytes: v.bytes }
    }
    const serialization = v.serialization as string
    const ok = eligible(v)
    if (ok) {
      running += v.bytes
    }
    if (ok && running <= pageBudgetBytes) {
      return {
        kind: 'json',
        serialization,
        bytes: v.bytes,
        text: v.text ?? 'x'.repeat(v.bytes),
      }
    }
    return { kind: 'large', serialization, bytes: v.bytes }
  })
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function sortedEvents(events: readonly CommEvent[]): CommEvent[] {
  return [...events].sort((a, b) => byText(a.key, b.key))
}

function sortedHistory(history: readonly CommHistory[]): CommHistory[] {
  return [...history].sort((a, b) => a.step - b.step || byText(a.key, b.key))
}

function sortedNotifications(rows: readonly CommNotification[]): CommNotification[] {
  return [...rows].sort((a, b) => a.createdAt - b.createdAt || byText(a.id, b.id))
}

function shownOf<T>(rows: readonly T[]): T[] {
  return rows.slice(0, communicationPage)
}

function eventItems(rows: readonly CommEvent[]) {
  const shown = shownOf(rows)
  const parts = partsOf(shown)
  return shown.map((r, i) => ({ key: r.key, value: parts[i] as PayloadPart }))
}

function historyItems(rows: readonly CommHistory[]) {
  const shown = shownOf(rows)
  const parts = partsOf(shown)
  return shown.map((r, i) => ({ step: r.step, key: r.key, value: parts[i] as PayloadPart }))
}

function notificationItems(rows: readonly CommNotification[]) {
  const shown = shownOf(rows)
  const parts = partsOf(shown)
  return shown.map((r, i) => ({
    id: r.id,
    topic: r.topic,
    consumed: r.consumedBy !== null,
    consumedByStep: r.consumedBy,
    createdAt: r.createdAt,
    message: parts[i] as PayloadPart,
  }))
}

function streamKeys(rows: readonly CommStream[]) {
  const keys = [...new Set(rows.map((r) => r.key))].sort(byText)
  return keys.map((key) => {
    const own = rows.filter((r) => r.key === key)
    const closing = own.filter((r) => r.text === closedMarker)
    return { key, values: own.length - closing.length, closed: closing.length > 0 }
  })
}

function streamValueItems(rows: readonly CommStream[]) {
  const shown = shownOf(rows)
  const parts = partsOf(shown)
  return shown.map((r, i) => ({
    offset: r.offset,
    closing: r.text === closedMarker,
    value: parts[i] as PayloadPart,
  }))
}

function nextOf<T>(total: number, items: readonly T[], position: (item: T) => unknown) {
  const last = items.at(-1)
  return total > communicationPage && last !== undefined ? position(last) : null
}

function expectLoaded(part: PayloadPart | null, v: Val): void {
  expect(part?.kind).toBe('json')
  expect(part).toMatchObject({ bytes: v.bytes })
  const text = (part as { text: string }).text
  expect(text.length).toBe(v.bytes)
  if (v.text !== null) {
    expect(text).toBe(v.text)
  }
}

export const communicationChecks: Check[] = [
  {
    key: 'readWorkflowCommunication',
    name: 'readWorkflowCommunication reads the totals and the first page of events, history, streams and notifications',
    covers: [
      'communication.totals',
      'communication.events',
      'communication.history',
      'communication.streams',
      'communication.notifications',
      'communication.page-budget',
    ],
    run: async (ctx) => {
      const { comm } = ctx.f
      const events = sortedEvents(comm.events)
      const history = sortedHistory(comm.history)
      const keys = streamKeys(comm.streams)
      const notifications = sortedNotifications(comm.notifications)
      const read = await ctx.read.readWorkflowCommunication(ctx.url, comm.workflow, ctx.settings)

      expect(read.totals).toEqual({
        events: events.length,
        history: history.length,
        streams: keys.length,
        notifications: notifications.length,
      })
      expect(events.length).toBeGreaterThan(communicationPage)

      const wantedEvents = eventItems(events)
      expect(read.events.items).toEqual(wantedEvents)
      expect(read.events.next).toEqual(nextOf(events.length, wantedEvents, (i) => i.key))
      const wide = wantedEvents.filter((i) => i.key.endsWith('-wide')).map((i) => i.value.kind)
      expect(wide).toContain('json')
      expect(wide).toContain('large')
      expect(wantedEvents.find((i) => i.key === 'e-050-big')?.value.kind).toBe('large')
      expect(wantedEvents.find((i) => i.key === 'e-051-pickle')?.value.kind).toBe('pickled')

      const wantedHistory = historyItems(history)
      expect(read.history.items).toEqual(wantedHistory)
      expect(read.history.next).toEqual(
        nextOf(history.length, wantedHistory, (i) => ({ step: i.step, key: i.key })),
      )

      const wantedKeys = shownOf(keys)
      expect(read.streams.items).toEqual(wantedKeys)
      expect(read.streams.next).toEqual(nextOf(keys.length, wantedKeys, (i) => i.key))
      expect(wantedKeys.find((k) => k.key === 'v-vals')).toBeUndefined()

      const wantedNotifications = notificationItems(notifications)
      expect(read.notifications.items).toEqual(wantedNotifications)
      expect(read.notifications.next).toEqual(
        nextOf(notifications.length, wantedNotifications, (i) => ({
          createdAt: i.createdAt,
          id: i.id,
        })),
      )
      expect(wantedNotifications.some((n) => n.topic === null)).toBe(true)
      expect(wantedNotifications.some((n) => n.consumed)).toBe(true)

      const none = await ctx.read.readWorkflowCommunication(ctx.url, ctx.f.id('ok1'), ctx.settings)
      expect(none).toEqual({
        totals: { events: 0, history: 0, streams: 0, notifications: 0 },
        events: { items: [], next: null },
        history: { items: [], next: null },
        streams: { items: [], next: null },
        notifications: { items: [], next: null },
      })
    },
  },
  {
    key: 'readCommunicationPage',
    name: 'readCommunicationPage continues each section after the last key, step or time of the first page',
    covers: [
      'communication.paging',
      'communication.events',
      'communication.history',
      'communication.streams',
      'communication.notifications',
    ],
    run: async (ctx) => {
      const { comm } = ctx.f
      const events = sortedEvents(comm.events)
      const history = sortedHistory(comm.history)
      const keys = streamKeys(comm.streams)
      const notifications = sortedNotifications(comm.notifications)
      const call = (request: Parameters<typeof ctx.read.readCommunicationPage>[2]) =>
        ctx.read.readCommunicationPage(ctx.url, comm.workflow, request, ctx.settings)

      const lastEvent = events[communicationPage - 1] as CommEvent
      expect(await call({ section: 'events', after: lastEvent.key })).toEqual({
        section: 'events',
        page: { items: eventItems(events.slice(communicationPage)), next: null },
      })
      expect(await call({ section: 'events', after: null })).toEqual({
        section: 'events',
        page: {
          items: eventItems(events),
          next: nextOf(events.length, eventItems(events), (i) => i.key),
        },
      })

      const lastHistory = history[communicationPage - 1] as CommHistory
      expect(
        await call({
          section: 'history',
          after: { step: lastHistory.step, key: lastHistory.key },
        }),
      ).toEqual({
        section: 'history',
        page: { items: historyItems(history.slice(communicationPage)), next: null },
      })

      const lastKey = (keys[communicationPage - 1] as { key: string }).key
      expect(await call({ section: 'streams', after: lastKey })).toEqual({
        section: 'streams',
        page: { items: keys.slice(communicationPage), next: null },
      })

      const lastNotification = notifications[communicationPage - 1] as CommNotification
      expect(
        await call({
          section: 'notifications',
          after: { createdAt: lastNotification.createdAt, id: lastNotification.id },
        }),
      ).toEqual({
        section: 'notifications',
        page: { items: notificationItems(notifications.slice(communicationPage)), next: null },
      })
    },
  },
  {
    key: 'readStreamValues',
    name: 'readStreamValues pages a stream by offset and marks the closing entry',
    covers: ['communication.streams', 'communication.paging', 'communication.page-budget'],
    run: async (ctx) => {
      const { comm } = ctx.f
      const stream = comm.streams
        .filter((s) => s.key === 'v-vals')
        .sort((a, b) => a.offset - b.offset)
      const first = await ctx.read.readStreamValues(
        ctx.url,
        comm.workflow,
        'v-vals',
        -1,
        ctx.settings,
      )
      const wantedFirst = streamValueItems(stream)
      expect(first.items).toEqual(wantedFirst)
      expect(first.next).toBe(199)
      expect(wantedFirst[10]?.value.kind).toBe('pickled')
      expect(wantedFirst[11]?.value.kind).toBe('large')
      const second = await ctx.read.readStreamValues(
        ctx.url,
        comm.workflow,
        'v-vals',
        199,
        ctx.settings,
      )
      expect(second.items).toEqual(streamValueItems(stream.slice(communicationPage)))
      expect(second.items.map((i) => i.offset)).toEqual([200, 201, 202, 203, 204, 205])
      expect(second.items.map((i) => i.closing)).toEqual([false, false, false, false, false, true])
      expect(second.next).toBeNull()
      const single = await ctx.read.readStreamValues(
        ctx.url,
        comm.workflow,
        's-000',
        -1,
        ctx.settings,
      )
      expect(single.items).toEqual([
        {
          offset: 0,
          closing: false,
          value: { kind: 'json', serialization: 'portable_json', bytes: 7, text: '"first"' },
        },
      ])
      expect(
        await ctx.read.readStreamValues(ctx.url, comm.workflow, 'no-such-key', -1, ctx.settings),
      ).toEqual({ items: [], next: null })
    },
  },
  {
    key: 'readCommunicationValue',
    name: 'readCommunicationValue loads one value of any kind on request up to 16 MiB',
    covers: ['communication.values'],
    run: async (ctx) => {
      const { comm } = ctx.f
      const load = (target: Parameters<typeof ctx.read.readCommunicationValue>[2]) =>
        ctx.read.readCommunicationValue(ctx.url, comm.workflow, target, ctx.settings)
      const event = (key: string) => comm.events.find((e) => e.key === key) as CommEvent
      expectLoaded(await load({ kind: 'event', key: 'e-050-big' }), event('e-050-big'))
      expectLoaded(await load({ kind: 'event', key: 'e-150-wide' }), event('e-150-wide'))
      expectLoaded(await load({ kind: 'event', key: 'e-000' }), event('e-000'))
      expect(await load({ kind: 'event', key: 'e-zz-huge' })).toEqual({
        kind: 'large',
        serialization: 'portable_json',
        bytes: loadCeiling + 1,
      })
      expect(await load({ kind: 'event', key: 'no-such-key' })).toBeNull()
      expectLoaded(
        await load({ kind: 'history', step: 5, key: 'h-big' }),
        comm.history.find((h) => h.key === 'h-big') as CommHistory,
      )
      expect(await load({ kind: 'history', step: 5, key: 'h-pickle' })).toEqual({
        kind: 'pickled',
        bytes: 16,
      })
      expect(await load({ kind: 'history', step: 9, key: 'h-big' })).toBeNull()
      expectLoaded(
        await load({ kind: 'stream', key: 'v-vals', offset: 11 }),
        comm.streams.find((s) => s.key === 'v-vals' && s.offset === 11) as CommStream,
      )
      expect(await load({ kind: 'stream', key: 'v-vals', offset: 10 })).toEqual({
        kind: 'pickled',
        bytes: 16,
      })
      expectLoaded(
        await load({ kind: 'notification', id: 'n-011' }),
        comm.notifications.find((n) => n.id === 'n-011') as CommNotification,
      )
      expect(await load({ kind: 'notification', id: 'n-010' })).toEqual({
        kind: 'pickled',
        bytes: 16,
      })
      expect(await load({ kind: 'notification', id: 'no-such-id' })).toBeNull()
    },
  },
]

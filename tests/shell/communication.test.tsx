import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToString as render } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  CommunicationSections,
  EventItem,
  StreamValuePages,
} from '../../src/components/workflows/CommunicationPanel'
import { PayloadSection } from '../../src/components/workflows/PayloadSection'
import type { WorkflowCommunication } from '../../src/server/dbos/read'

const scope = {
  connectionId: 'c1',
  workflowId: 'wf-1',
  limits: { inlineLimitBytes: 262_144, loadLimitBytes: 16_777_216 },
}

const empty: WorkflowCommunication = {
  totals: { events: 0, history: 0, streams: 0, notifications: 0 },
  events: { items: [], next: null },
  history: { items: [], next: null },
  streams: { items: [], next: null },
  notifications: { items: [], next: null },
}

function sections(data: WorkflowCommunication): string {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <CommunicationSections scope={scope} data={data} />
    </QueryClientProvider>,
  )
}

function section(html: string, id: string): string {
  const found = new RegExp(
    `<section[^>]*data-communication-section="${id}"[^>]*>(.*?)</section>\\s*(?=<section data-communication-section|$)`,
    's',
  ).exec(html)
  if (found === null) {
    throw new Error(`no ${id} section`)
  }
  return found[0]
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()

describe('a workflow with nothing communicated', () => {
  it('shows three empty states, and no history section, not an error', () => {
    const html = sections(empty)
    expect(html).not.toContain('role="alert"')
    expect(html.match(/data-communication-empty/g)).toHaveLength(3)
    expect(html).toContain('This workflow has set no events.')
    expect(html).not.toContain('data-communication-section="history"')
    expect(html).toContain('This workflow has written no streams.')
    expect(html).toContain('No notifications were sent to this workflow.')
    expect(html).not.toContain('data-communication-item')
  })
})

describe('events and event history', () => {
  const data: WorkflowCommunication = {
    ...empty,
    totals: { ...empty.totals, events: 4, history: 2 },
    events: {
      items: [
        {
          key: 'stage',
          value: { kind: 'json', serialization: 'portable_json', bytes: 9, text: '"charged"' },
        },
        {
          key: 'order',
          value: {
            kind: 'json',
            serialization: 'portable_json',
            bytes: 25,
            text: '{"id":7,"lines":[1,2]}',
          },
        },
        { key: 'py', value: { kind: 'pickled', bytes: 24 } },
        { key: 'huge', value: { kind: 'large', serialization: 'portable_json', bytes: 300_002 } },
      ],
      next: null,
    },
    history: {
      items: [
        {
          step: 3,
          key: 'stage',
          value: { kind: 'json', serialization: 'portable_json', bytes: 11, text: '"validated"' },
        },
        { step: 4, key: 'stage', value: { kind: 'pickled', bytes: 30 } },
      ],
      next: null,
    },
  }

  it('shows the key and the value, JSON formatted, with the size', () => {
    const events = section(sections(data), 'events')
    expect(events).toContain('data-key="stage"')
    expect(text(events)).toContain('"charged"')
    expect(text(events)).toContain('"id": 7')
    expect(text(events)).toContain('9 bytes')
    expect(text(events)).toContain('Showing 4 of 4 events')
  })

  it('names a pickle and its size and never shows content', () => {
    const events = section(sections(data), 'events')
    expect(events).toContain('pickled, not decoded')
    expect(events).toContain('24 bytes')
  })

  it('offers to load a value over 256 KiB, and sends no text for it', () => {
    const events = section(sections(data), 'events')
    expect(events).toContain('data-payload-load')
    expect(events).toContain('Load 293 KiB')
  })

  it('shows the step of each history entry', () => {
    const history = section(sections(data), 'history')
    expect(history).toContain('data-step="3"')
    expect(text(history)).toContain('stage at step 3')
    expect(text(history)).toContain('stage at step 4')
    expect(text(history)).toContain('Showing 2 of 2 changes')
  })

  it('escapes markup in a value', () => {
    const attack = '<img src=x onerror=alert(1)>'
    const html = sections({
      ...data,
      events: {
        items: [
          {
            key: attack,
            value: {
              kind: 'json',
              serialization: 'portable_json',
              bytes: 40,
              text: JSON.stringify(attack),
            },
          },
        ],
        next: null,
      },
    })
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x')
  })
})

describe('paging', () => {
  it('shows how many of the total are on screen and offers more when a page was full', () => {
    const items = Array.from({ length: 200 }, (_, i) => ({
      key: `k${i}`,
      value: { kind: 'json' as const, serialization: 'portable_json', bytes: 3, text: '"v"' },
    }))
    const html = sections({
      ...empty,
      totals: { ...empty.totals, events: 450 },
      events: { items, next: 'k199' },
    })
    const events = section(html, 'events')
    expect(events).toContain('data-communication-shown="200"')
    expect(events).toContain('data-communication-of="450"')
    expect(text(events)).toContain('Showing 200 of 450 events')
    expect(events).toContain('data-communication-more="events"')
    expect(text(events)).toContain('Load more events')
  })

  it('offers more after the last loaded row when the total says rows arrived since', () => {
    const items = Array.from({ length: 450 }, (_, i) => ({
      key: `k${i}`,
      value: { kind: 'json' as const, serialization: 'portable_json', bytes: 3, text: '"v"' },
    }))
    const html = sections({
      ...empty,
      totals: { ...empty.totals, events: 460 },
      events: { items, next: null },
    })
    expect(section(html, 'events')).toContain('data-communication-more="events"')
  })

  it('offers no more when the last page is on screen', () => {
    const html = sections({
      ...empty,
      totals: { ...empty.totals, events: 1 },
      events: {
        items: [
          {
            key: 'a',
            value: { kind: 'json', serialization: 'portable_json', bytes: 3, text: '"v"' },
          },
        ],
        next: null,
      },
    })
    expect(html).not.toContain('data-communication-more')
  })
})

describe('streams', () => {
  it('lists each stream with its number of values, closed until asked', () => {
    const html = sections({
      ...empty,
      totals: { ...empty.totals, streams: 2 },
      streams: {
        items: [
          { key: 'audit', values: 2, closed: true },
          { key: 'blob', values: 1, closed: false },
        ],
        next: null,
      },
    })
    const streams = section(html, 'streams')
    expect(streams).toContain('data-key="audit"')
    expect(text(streams)).toContain('audit 2 values, closed')
    expect(text(streams)).toContain('blob 1 value')
    expect(streams).toContain('aria-expanded="false"')
    expect(streams).not.toContain('data-communication-stream-values')
  })

  it('counts a stream without its closing marker, and shows the marker as closed', () => {
    const html = render(
      <QueryClientProvider client={new QueryClient()}>
        <StreamValuePages
          scope={scope}
          stream={{ key: 'audit', values: 2, closed: true }}
          base={{
            items: [
              { offset: 0, closing: false, value: { kind: 'pickled', bytes: 20 } },
              { offset: 1, closing: false, value: { kind: 'pickled', bytes: 21 } },
              {
                offset: 2,
                closing: true,
                value: { kind: 'json', serialization: 'portable_json', bytes: 24, text: '"x"' },
              },
            ],
            next: null,
          }}
        />
      </QueryClientProvider>,
    )
    expect(text(html)).toContain('Showing 2 of 2 values')
    expect(html.match(/data-communication-item="stream-value"/g)).toHaveLength(2)
    expect(html).toContain('data-communication-item="stream-closed"')
    expect(text(html)).toContain('Stream closed (marker at offset 2)')
    expect(html).not.toContain('Value 2')
    expect(html).not.toContain('data-communication-more')
  })

  it('offers more values when the total says rows arrived after the last page', () => {
    const html = render(
      <QueryClientProvider client={new QueryClient()}>
        <StreamValuePages
          scope={scope}
          stream={{ key: 'audit', values: 3, closed: false }}
          base={{
            items: [
              { offset: 0, closing: false, value: { kind: 'pickled', bytes: 20 } },
              { offset: 1, closing: false, value: { kind: 'pickled', bytes: 21 } },
            ],
            next: null,
          }}
        />
      </QueryClientProvider>,
    )
    expect(html).toContain('data-communication-more="stream-values"')
  })
})

describe('notifications', () => {
  const data: WorkflowCommunication = {
    ...empty,
    totals: { ...empty.totals, notifications: 2 },
    notifications: {
      items: [
        {
          id: 'm1',
          topic: 'approval',
          consumed: true,
          consumedByStep: 7,
          createdAt: Date.UTC(2026, 10, 21, 11, 34, 9),
          message: { kind: 'json', serialization: 'portable_json', bytes: 10, text: '"go ahead"' },
        },
        {
          id: 'm2',
          topic: null,
          consumed: false,
          consumedByStep: null,
          createdAt: Date.UTC(2026, 10, 21, 11, 35, 0),
          message: { kind: 'pickled', bytes: 28 },
        },
      ],
      next: null,
    },
  }

  it('shows topic, message, whether it was consumed as a word and an icon, and the time', () => {
    const html = section(sections(data), 'notifications')
    const first = html.split('data-communication-item="notification"')[1] ?? ''
    expect(text(first)).toContain('Topic: approval')
    expect(text(first)).toContain('consumed by step 7')
    expect(text(first)).not.toContain('not consumed')
    expect(text(first)).toContain('2026-11-21 11:34:09 UTC')
    expect(text(first)).toContain('"go ahead"')
    const second = html.split('data-communication-item="notification"')[2] ?? ''
    expect(text(second)).toContain('no topic')
    expect(text(second)).toContain('not consumed')
    expect(second).toContain('pickled, not decoded')
    expect(html).toContain('<svg')
  })
})

describe('a value left out of a page by the size budget', () => {
  it('says why, in the words of a value, under a heading one level below its section', () => {
    const html = render(
      <PayloadSection
        side="communication"
        title="stage"
        part={{ kind: 'large', serialization: 'portable_json', bytes: 150_000 }}
        emptyWords=""
        noun="value"
        level={4}
        load={{
          state: 'idle',
          limitBytes: 16_777_216,
          inlineLimitBytes: 262_144,
          onLoad: () => undefined,
        }}
      />,
    )
    expect(html).toContain('<h4')
    expect(html).not.toContain('<h3')
    expect(text(html)).toContain('This value is 146 KiB')
    expect(text(html)).toContain('the page already holds as much text as it loads at once')
    expect(html).toContain('data-payload-load')
  })
})

describe('the event item', () => {
  it('is memoized, so each release step on leave skips the items whose event did not change', () => {
    expect((EventItem as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'))
  })
})

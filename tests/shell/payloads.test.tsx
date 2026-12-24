import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DetailTabs } from '../../src/components/workflows/DetailTabs'
import { PayloadSection } from '../../src/components/workflows/PayloadSection'
import type { PayloadPart } from '../../src/server/dbos/payload'
import type { WorkflowDetail } from '../../src/server/dbos/read'

const load = {
  state: 'idle' as const,
  limitBytes: 16_777_216,
  inlineLimitBytes: 262_144,
  onLoad: () => undefined,
}

function section(part: PayloadPart, options: { emptyWords?: string; loadable?: boolean } = {}) {
  return renderToString(
    <PayloadSection
      side="input"
      title="Input"
      part={part}
      emptyWords={options.emptyWords ?? 'nothing here'}
      load={options.loadable === false ? null : load}
    />,
  )
}

const workflow: WorkflowDetail = {
  id: 'wf-1',
  status: 'SUCCESS',
  name: 'checkout',
  queue: null,
  executorId: null,
  applicationVersion: null,
  applicationName: null,
  createdAt: 1,
  startedAt: 2,
  completedAt: 3,
  recoveryAttempts: 1,
  serialization: 'js_superjson',
  error: null,
  errorBytes: null,
}

describe('a JSON payload', () => {
  it('is shown formatted, with its size', () => {
    const html = section({
      kind: 'json',
      serialization: 'portable_json',
      bytes: 20,
      text: '{"order":7,"lines":[1,2]}',
    })
    expect(html).toContain('data-payload-kind="json"')
    expect(html).toContain('&quot;order&quot;: 7')
    expect(html).toContain('20 bytes')
  })

  it('escapes markup so payload text can never run', () => {
    const attack = '</pre><img src=x onerror=alert(1)><script>alert(2)</script>'
    const html = section({
      kind: 'json',
      serialization: 'portable_json',
      bytes: 80,
      text: JSON.stringify({ attack }),
    })
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('onerror=alert(1)><')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html.match(/<pre/g)).toHaveLength(1)
    expect(html.match(/<\/pre>/g)).toHaveLength(1)
  })

  it('escapes markup in text that is not valid JSON, and says it is not valid', () => {
    const html = section({
      kind: 'json',
      serialization: 'portable_json',
      bytes: 30,
      text: '<b onmouseover=alert(1)>not json</b>',
    })
    expect(html).toContain('data-payload-kind="invalid"')
    expect(html).toContain('not valid JSON')
    expect(html).not.toContain('<b onmouseover')
    expect(html).toContain('&lt;b onmouseover=alert(1)&gt;')
  })

  it('puts superjson type information apart from the value', () => {
    const stored = JSON.stringify({
      json: { when: '2026-11-01T12:30:00.000Z' },
      meta: { values: { when: ['Date'] } },
      __dbos_serializer: 'superjson',
    })
    const html = section({ kind: 'json', serialization: 'js_superjson', bytes: 99, text: stored })
    expect(html).toContain('data-payload-notes')
    expect(html).toContain('Type information')
    expect(html).not.toContain('__dbos_serializer')
  })
})

describe('a payload that is not shown', () => {
  it('names a pickle and its size and has no content', () => {
    const html = section({ kind: 'pickled', bytes: 24 })
    expect(html).toContain('pickled, not decoded')
    expect(html).toContain('24 bytes')
    expect(html).not.toContain('data-payload-text')
    expect(html).not.toContain('data-payload-load')
  })

  it('names an unknown format and its size and has no content', () => {
    const html = section({ kind: 'unknown', format: 'yaml_v2', bytes: 2_048 })
    expect(html).toContain('data-payload-format')
    expect(html).toContain('yaml_v2')
    expect(html).toContain('2 KiB')
    expect(html).not.toContain('data-payload-text')
    const none = section({ kind: 'unknown', format: null, bytes: 5 })
    expect(none).toContain('not recorded')
  })

  it('shows the size of a large payload and a load control, and no content', () => {
    const html = section({ kind: 'large', serialization: 'portable_json', bytes: 300_002 })
    expect(html).toContain('data-payload-kind="large"')
    expect(html).toContain('293 KiB')
    expect(html).toContain('256 KiB')
    expect(html).toMatch(/<button[^>]*data-payload-load/)
    expect(html).not.toContain('data-payload-text')
  })

  it('offers no load control for a payload over what the app will load', () => {
    const html = section({ kind: 'large', serialization: 'portable_json', bytes: 20_000_000 })
    expect(html).not.toContain('data-payload-load')
    expect(html).toContain('this app will load')
  })

  it('says so when there is nothing to show', () => {
    const html = section(
      { kind: 'absent' },
      { emptyWords: 'No output yet: the workflow has not finished.' },
    )
    expect(html).toContain('data-payload-kind="absent"')
    expect(html).toContain('No output yet: the workflow has not finished.')
  })
})

describe('the tab strip', () => {
  it('has the five tabs in order, with Timeline, Steps, Input / Output, Events and streams and Related enabled', () => {
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <DetailTabs connectionId="c1" workflow={workflow} asOfMs={10} />
      </QueryClientProvider>,
    )
    const accessibleName = (inner: string) =>
      inner.replace(/<span aria-hidden="true">.*?<\/span>/g, '').replace(/<[^>]+>/g, '')
    const buttons = [...html.matchAll(/<button([^>]*)role="tab"([^>]*)>(.*?)<\/button>/g)]
    expect(buttons.map((b) => accessibleName(b[3] ?? ''))).toEqual([
      'Timeline',
      'Steps',
      'Input / Output',
      'Events and streams',
      'Related',
    ])
    const enabled = buttons.filter((b) => !`${b[1]}${b[2]}`.includes('disabled'))
    expect(enabled.map((b) => accessibleName(b[3] ?? ''))).toEqual([
      'Timeline',
      'Steps',
      'Input / Output',
      'Events and streams',
      'Related',
    ])
  })
})

describe('a payload too deep or too large to format', () => {
  it('renders the stored text with a notice instead of throwing, at 100,000 levels', () => {
    const text = `${'['.repeat(100_000)}${']'.repeat(100_000)}`
    const html = section({ kind: 'json', serialization: 'portable_json', bytes: text.length, text })
    expect(html).toContain('data-payload-kind="unformatted"')
    expect(html).toContain('nested too deeply to format')
    expect(html).toContain('data-payload-text')
  })

  it('renders a payload over 1 MiB as stored with a notice', () => {
    const text = `["${'x'.repeat(2_000_000)}"]`
    const html = section({ kind: 'json', serialization: 'portable_json', bytes: text.length, text })
    expect(html).toContain('data-payload-kind="unformatted"')
    expect(html).toContain('over 1 MiB')
  })

  it('still escapes markup in text shown as stored', () => {
    const text = `${'['.repeat(100)}"<img src=x onerror=alert(1)>"${']'.repeat(100)}`
    const html = section({ kind: 'json', serialization: 'portable_json', bytes: text.length, text })
    expect(html).toContain('data-payload-kind="unformatted"')
    expect(html).not.toContain('<img')
  })
})

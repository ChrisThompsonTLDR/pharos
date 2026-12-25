import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AuditLogEntry } from '../../src/audit/client'
import { auditUrl, noFilters } from '../../src/audit/client'
import { AuditRow, AuditTable, formatAuditTime } from '../../src/components/audit/AuditTable'
import { ChainLine } from '../../src/components/audit/ChainLine'

const base: AuditLogEntry = {
  id: '7',
  occurredAt: '2026-11-20T08:30:15.123456Z',
  actor: 'oscar',
  actorId: '4',
  actorRole: 'operator',
  action: 'cancel',
  connectionId: '2',
  connectionName: 'shop',
  targetIds: ['wf-1'],
  targetCount: 1,
  parameters: {},
  outcome: 'succeeded',
  message: null,
  parentId: null,
  detailCount: 0,
}

const render = (entries: AuditLogEntry[]) =>
  renderToString(<AuditTable entries={entries} onShowDetails={() => {}} />)

describe('the audit table for user and connection changes', () => {
  it.each([
    ['user_create', { username: 'gwen', role: 'viewer' }, 'Created user gwen as viewer'],
    [
      'user_role',
      { username: 'gwen', from: 'viewer', to: 'admin' },
      'Changed gwen from viewer to admin',
    ],
    ['user_disable', { username: 'gwen' }, 'Disabled user gwen'],
    ['user_enable', { username: 'gwen' }, 'Enabled user gwen'],
    ['user_delete', { username: 'gwen', role: 'admin', source: 'local' }, 'Deleted user gwen'],
    ['connection_create', {}, 'Created the connection'],
    [
      'connection_update',
      { changed: 'name, write', previousName: 'old' },
      'Changed name, write (was old)',
    ],
    ['connection_delete', {}, 'Deleted the connection'],
  ] as const)('says in words what %s did', (action, parameters, text) => {
    const html = render([{ ...base, action, parameters }])
    expect(html).toContain('font-mono">' + action)
    expect(html).toContain(text)
  })

  it('adds no sentence for an action it has no words for', () => {
    expect(render([{ ...base, action: 'cancel' }])).not.toContain('data-change')
  })
})

describe('the audit table', () => {
  it.each([
    ['attempted', 'Attempted'],
    ['succeeded', 'Succeeded'],
    ['failed', 'Failed'],
    ['refused', 'Refused'],
    ['skipped', 'Skipped'],
  ] as const)('shows the %s outcome as a word and an icon, not by color', (outcome, word) => {
    const html = render([{ ...base, outcome }])
    expect(html).toContain(`data-outcome="${outcome}"`)
    expect(html).toMatch(
      new RegExp(`<svg[^>]*aria-hidden="true"[^>]*>.*</svg>\\s*(<!-- -->)?${word}`, 's'),
    )
  })

  it('shows actor, action, targets, connection and a UTC time', () => {
    const html = render([base])
    expect(html).toContain('oscar')
    expect(html).toContain('operator, user 4')
    expect(html).toContain('cancel')
    expect(html).toContain('wf-1')
    expect(html).toContain('shop')
    expect(formatAuditTime(base.occurredAt)).toBe('2026-11-20 08:30:15 UTC')
    expect(html).toContain('2026-11-20 08:30:15 UTC')
  })

  it('shows the anonymous actor as such, with no user id', () => {
    const html = render([{ ...base, actor: 'anonymous', actorId: null, actorRole: 'admin' }])
    expect(html).toContain('anonymous')
    expect(html).toContain('admin, no sign-in, no user id')
  })

  it('labels a row written before ids were recorded differently from anonymous', () => {
    const html = render([{ ...base, actor: 'vera', actorId: null, actorRole: 'viewer' }])
    expect(html).toContain('viewer, written before user ids were recorded')
    expect(html).not.toContain('no sign-in')
  })

  it('says how many targets a long list holds', () => {
    const html = render([
      { ...base, targetIds: ['a', 'b', 'c', 'd'], targetCount: 250, action: 'bulk-cancel' },
    ])
    expect(html).toContain('a, b, c')
    expect(html).toContain('and 247 more (250 in all)')
  })

  it('links a summary entry to its detail entries and a detail entry to its summary', () => {
    const html = render([
      { ...base, id: '9', detailCount: 2 },
      { ...base, id: '10', parentId: '9' },
    ])
    expect(html).toContain('Show its 2 detail entries')
    expect(html).toContain('Part of summary #9')
  })
})

describe('the audit request', () => {
  it('sends only the filters that are set and the cursor', () => {
    expect(auditUrl(noFilters, null)).toBe('/api/audit')
    expect(
      auditUrl({ ...noFilters, actor: 'oscar', from: '2026-11-20T00:00:00.000Z' }, 'c_1'),
    ).toBe('/api/audit?actor=oscar&from=2026-11-20T00%3A00%3A00.000Z&after=c_1')
  })
})

describe('the chain line', () => {
  it('says intact with a word and an icon', () => {
    const html = renderToString(
      <ChainLine status={{ state: 'intact', throughId: '41', chainedRows: 9, headHash: 'ab' }} />,
    )
    expect(html).toContain('data-chain="intact"')
    expect(html).toContain('Chain intact through entry #41')
    expect(html).toContain('<svg')
  })

  it('says BROKEN with the entry, a word and an icon', () => {
    const html = renderToString(
      <ChainLine
        status={{
          state: 'broken',
          brokenAtId: '17',
          reason: 'this row was changed',
          chainedRows: 9,
        }}
      />,
    )
    expect(html).toContain('data-chain="broken"')
    expect(html).toContain('Chain BROKEN at entry #17: this row was changed')
    expect(html).toContain('<svg')
  })
})

describe('the audit row', () => {
  it('is memoized, so each release step on leave skips the rows whose entry did not change', () => {
    expect((AuditRow as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'))
  })
})

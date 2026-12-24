import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AppShell, type ShellSession } from '../../src/components/shell/AppShell'
import { Header, type HeaderProps } from '../../src/components/shell/Header'
import { PLACEHOLDER_SESSION } from '../../src/components/shell/placeholderSession'
import { applicationChoices, headerScopeFor } from '../../src/components/shell/scope'

const headerProps: HeaderProps = {
  connections: ['alpha', 'beta'],
  connection: 'beta',
  onConnectionChange: () => {},
  applications: [],
  application: '',
  onApplicationChange: () => {},
  range: '24h',
  onRangeChange: () => {},
  refreshLabel: 'every 5 s',
  user: { name: 'alice', role: 'admin' },
}

describe('app shell', () => {
  it('refuses a session whose connections are missing', () => {
    const missing = { ...PLACEHOLDER_SESSION, connections: undefined } as unknown as ShellSession
    expect(() =>
      renderToString(
        <AppShell session={missing}>
          <p>body</p>
        </AppShell>,
      ),
    ).toThrow(/connections/)
  })
})

describe('header connection switch', () => {
  it('says there are no connections, and offers an admin the way to add one', () => {
    const html = renderToString(
      <Header {...headerProps} connections={[]} connection="" canManageConnections />,
    )
    expect(html).toContain('No connections')
    expect(html).toContain('href="/connections"')
  })

  it('does not offer a viewer a link to manage connections', () => {
    const html = renderToString(<Header {...headerProps} connections={[]} connection="" />)
    expect(html).toContain('No connections')
    expect(html).not.toContain('href="/connections"')
  })

  it('asks the user to choose when connections exist but none is chosen', () => {
    const html = renderToString(<Header {...headerProps} connection="" />)
    expect(html).toContain('Choose a connection')
    expect(html).toContain('>alpha</option>')
    expect(html).not.toContain('No connections')
    expect(html).toMatch(
      /<option value="" disabled=""[^>]*selected|<option[^>]*selected[^>]*>Choose a connection/,
    )
  })

  it('shows a failed switch in the header as an alert', () => {
    const html = renderToString(
      <Header {...headerProps} connectionError="that connection does not exist" />,
    )
    expect(html).toContain('role="alert"')
    expect(html).toContain('that connection does not exist')
  })

  it('shows no alert when nothing failed', () => {
    expect(renderToString(<Header {...headerProps} />)).not.toContain('role="alert"')
  })

  it('lists the connections and shows the active one', () => {
    const html = renderToString(<Header {...headerProps} />)
    expect(html).toContain('>alpha</option>')
    expect(html).toContain('>beta</option>')
    expect(html).not.toContain('No connections')
  })
})

describe('header time range', () => {
  it('offers the three presets and a custom range', () => {
    const html = renderToString(<Header {...headerProps} />)
    for (const label of ['last 1h', 'last 24h', 'last 7d', 'custom range']) {
      expect(html).toContain(`>${label}</option>`)
    }
    expect(html).not.toContain('all time')
    expect(html).not.toContain('datetime-local')
  })

  it('shows the start and the end of a custom range', () => {
    const html = renderToString(
      <Header
        {...headerProps}
        range="custom"
        customRange={{ fromMs: Date.UTC(2026, 10, 19, 8, 30), toMs: Date.UTC(2026, 10, 20, 9, 45) }}
      />,
    )
    expect(html).toContain('aria-label="Range start"')
    expect(html).toContain('aria-label="Range end"')
    expect(html.match(/type="datetime-local"/g)).toHaveLength(2)
  })
})

describe('the change-password link', () => {
  it('shows a link to the account page when the session gives one', () => {
    const html = renderToString(
      <Header {...headerProps} accountHref="/account" onSignOut={() => {}} />,
    )
    expect(html).toMatch(/<a[^>]*href="\/account"[^>]*>[\s\S]*Change password/)
  })

  it('shows none without one', () => {
    expect(renderToString(<Header {...headerProps} onSignOut={() => {}} />)).not.toContain(
      'Change password',
    )
  })
})

describe('header on a phone', () => {
  it('keeps the name, connection and a menu button in the first row and puts the rest in the menu', () => {
    const html = renderToString(<Header {...headerProps} onSignOut={() => {}} />)
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*aria-controls="header-menu"/)
    expect(html).toContain('>Menu</button>')
    const menu = html.slice(html.indexOf('id="header-menu"'))
    expect(menu).toContain('max-sm:hidden')
    expect(menu).toContain('aria-label="Application"')
    expect(menu).toContain('Sign out')
    expect(html.slice(0, html.indexOf('id="header-menu"'))).not.toContain('Sign out')
  })

  it('gives every control a phone can press a 44 px minimum height', () => {
    const html = renderToString(
      <Header {...headerProps} canManageConnections onSignOut={() => {}} />,
    )
    const pressable = html.match(/<(?:button|a|label|select aria-label)[^>]*>/g) ?? []
    expect(pressable.length).toBeGreaterThanOrEqual(6)
    for (const tag of pressable) expect(tag).toContain('max-sm:min-h-[44px]')
  })

  it('never lets a chip break across lines', () => {
    const html = renderToString(<Header {...headerProps} onSignOut={() => {}} />)
    const chips = html.match(/<(?:span|button|label|a)[^>]*rounded-full[^>]*>/g) ?? []
    expect(chips.length).toBeGreaterThanOrEqual(4)
    for (const chip of chips) expect(chip).toContain('whitespace-nowrap')
  })
})

describe('header application and time range scope', () => {
  it('lists every application it is given with "All applications" first, and selects the chosen one', () => {
    const html = renderToString(
      <Header {...headerProps} applications={['billing', 'shop']} application="shop" />,
    )
    expect(html).toContain('>All applications</option>')
    expect(html).toContain('>billing</option>')
    expect(html).toMatch(/<option[^>]*selected[^>]*>shop<\/option>/)
  })

  it('disables the application filter on a screen that does not use it, and says so', () => {
    const html = renderToString(<Header {...headerProps} applicationDisabled />)
    expect(html).toMatch(/<select[^>]*aria-label="Application"[^>]*disabled/)
    expect(html).toContain('applies to the Workflows screen')
  })

  it('says when the list of applications is cut short, as an option that cannot be chosen', () => {
    const html = renderToString(
      <Header
        {...headerProps}
        applications={['shop']}
        applicationsNote="More applications exist than are listed; narrow the time range"
      />,
    )
    expect(html).toMatch(/<option disabled=""[^>]*>More applications exist/)
  })

  it('disables the longer presets and says why in the control', () => {
    const html = renderToString(
      <Header {...headerProps} disabledRanges={['7d']} rangeLimitNote="Limited to 24 hours" />,
    )
    expect(html).toMatch(/<option value="7d" disabled=""/)
    expect(html).not.toMatch(/<option value="1h" disabled/)
    expect(html).toContain('title="Limited to 24 hours"')
  })

  it('replaces the range with a disabled label that says why on a screen that ignores it', () => {
    const html = renderToString(
      <Header
        {...headerProps}
        rangeFixed={{ label: 'last 1h', reason: 'Executors always shows the last hour' }}
      />,
    )
    expect(html).toMatch(/<select[^>]*aria-label="Time range"[^>]*disabled/)
    expect(html).toContain('title="Executors always shows the last hour"')
    expect(html).toContain('>last 1h</option>')
    expect(html).not.toContain('last 24h')
  })

  it('declares which header controls each screen uses', () => {
    expect(headerScopeFor('/workflows')).toEqual({ applicationReason: null, range: null })
    expect(headerScopeFor('/').applicationReason).toMatch(/Workflows screen/)
    expect(headerScopeFor('/').range).toBeNull()
    expect(headerScopeFor('/executors').range?.reason).toBe('Executors always shows the last hour')
    for (const path of ['/audit-log', '/users', '/connections', '/queues', '/schedules']) {
      expect(headerScopeFor(path).range?.reason, path).toBeTruthy()
      expect(headerScopeFor(path).applicationReason, path).toBeTruthy()
    }
  })

  it('keeps a chosen application that is not in the list', () => {
    expect(applicationChoices('ghost', ['shop'])).toEqual(['ghost', 'shop'])
    expect(applicationChoices('shop', ['shop'])).toEqual(['shop'])
    expect(applicationChoices('', ['shop'])).toEqual(['shop'])
  })
})

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { CreateActions } from '../../src/components/workflows/CreateActions'
import type { Role } from '../../src/server/auth/policy'

function actions(role: Role, schemaVersion: number): string {
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <CreateActions role={role} schemaVersion={schemaVersion} csrfToken={null} connectionId="1" />
    </QueryClientProvider>,
  )
}

function button(html: string, action: string): string {
  const found = new RegExp(`<button[^>]*data-create="${action}"[^>]*>`).exec(html)
  if (found === null) {
    throw new Error(`no ${action} button`)
  }
  return found[0]
}

describe('the Enqueue and Send message buttons above the workflow list', () => {
  it.each(['operator', 'admin'] as const)('are enabled for an %s on a supported schema', (role) => {
    const html = actions(role, 132)
    for (const action of ['enqueue', 'send']) {
      expect(button(html, action)).toContain('data-available="true"')
      expect(button(html, action)).not.toContain('disabled=""')
    }
    expect(html).not.toContain('data-reason')
  })

  it('are disabled for a viewer, each with the role as the reason', () => {
    const html = actions('viewer', 132)
    for (const action of ['enqueue', 'send']) {
      expect(button(html, action)).toContain('disabled=""')
    }
    expect(html).toContain('Enqueue needs the operator role; you are signed in as viewer.')
    expect(html).toContain('Send message needs the operator role; you are signed in as viewer.')
  })

  it('are disabled on schema 125, each with the schema as the reason', () => {
    const html = actions('operator', 125)
    for (const action of ['enqueue', 'send']) {
      expect(button(html, action)).toContain('disabled=""')
    }
    expect(
      html.match(/Actions need DBOS schema 126 or newer; this database is at 125\./g),
    ).toHaveLength(2)
  })

  it('sit behind one New menu on a phone that starts closed', () => {
    const html = actions('operator', 132)
    expect(html).toMatch(/<button[^>]*data-create-menu[^>]*aria-expanded="false"/)
    expect(html).toMatch(/<ul[^>]*class="hidden lg:flex/)
  })

  it('open no form until a button is pressed', () => {
    const html = actions('operator', 132)
    expect(html).not.toContain('data-confirm=')
  })
})

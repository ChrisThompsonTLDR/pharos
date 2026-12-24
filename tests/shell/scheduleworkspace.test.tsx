import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ScheduleWorkspace } from '../../src/components/schedules/ScheduleWorkspace'
import type { Role } from '../../src/server/auth/policy'

const schedule = {
  name: 'billing',
  workflow: 'nightly_report',
  cron: '0 3 * * *',
  status: 'ACTIVE',
  queue: null,
  application: 'billing-typescript',
  timezone: null,
  automaticBackfill: false,
  lastFiredAt: null,
  context: { format: 'superjson' as const, bytes: 61 },
}

function workspace(role: Role, schemaVersion: number, schedules = [schedule]): string {
  return renderToString(
    <ScheduleWorkspace
      schedules={schedules}
      role={role}
      schemaVersion={schemaVersion}
      csrfToken={null}
      empty={<p data-state="empty">No schedules</p>}
    />,
  )
}

function createButton(html: string): string {
  const found = /<button[^>]*data-create="schedule"[^>]*>/.exec(html)
  if (found === null) {
    throw new Error('no Create schedule button')
  }
  return found[0]
}

describe('the Create schedule button above the schedule table', () => {
  it('is enabled for an admin on a supported schema', () => {
    const html = workspace('admin', 132)
    expect(createButton(html)).toContain('data-available="true"')
    expect(createButton(html)).not.toContain('disabled=""')
    expect(html).not.toContain('data-reason="create"')
  })

  it.each(['viewer', 'operator'] as const)(
    'is disabled for a %s with the role as the reason',
    (role) => {
      const html = workspace(role, 132)
      expect(createButton(html)).toContain('disabled=""')
      expect(html).toContain(`Create schedule needs the admin role; you are signed in as ${role}.`)
    },
  )

  it('is disabled on schema 125 with the schema as the reason', () => {
    const html = workspace('admin', 125)
    expect(createButton(html)).toContain('disabled=""')
    expect(html).toContain(
      'Actions need DBOS schema 126 or newer; this database is at 125. Reads still work.',
    )
  })

  it('stays available with no schedules, next to the empty state', () => {
    const html = workspace('admin', 132, [])
    expect(createButton(html)).not.toContain('disabled=""')
    expect(html).toContain('data-state="empty"')
    expect(html).not.toContain('<table')
  })

  it('opens no dialog until a button is pressed', () => {
    expect(workspace('admin', 132)).not.toContain('data-confirm=')
  })
})

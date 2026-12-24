import { readFileSync } from 'node:fs'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { gridTable, identifier } from '../../src/components/responsive/cardTable'
import { SchedulesEmpty, SchedulesError } from '../../src/components/schedules/ScheduleStates'
import { ScheduleState, ScheduleTable } from '../../src/components/schedules/ScheduleTable'
import { ScheduleListError } from '../../src/schedules/client'

const base = {
  workflow: 'nightly_report',
  cron: '0 3 * * *',
  status: 'ACTIVE',
  queue: null,
  application: null,
  timezone: 'UTC',
  automaticBackfill: false,
  lastFiredAt: null,
}

const controls = { role: 'admin' as const, schemaVersion: 132, onOpen: () => undefined }

describe('the schedule table', () => {
  const html = renderToString(
    <ScheduleTable
      schedules={[
        {
          ...base,
          name: 'orders',
          application: 'orders-python',
          context: { format: 'pickle', bytes: 1234 },
        },
        {
          ...base,
          name: 'billing',
          status: 'PAUSED',
          queue: 'ts-reports',
          application: 'billing-typescript',
          context: { format: 'superjson', bytes: 61 },
        },
      ]}
      controls={controls}
    />,
  )

  it('has a column for the name, workflow, cron, state, queue and context format', () => {
    for (const heading of ['Name', 'Workflow', 'Cron', 'State', 'Queue', 'Context format']) {
      expect(html).toContain(`>${heading}</th>`)
    }
  })

  it('states the format in words and the size in bytes', () => {
    expect(html).toContain('Pickle (Python), not decoded')
    expect(html).toContain('JSON text (superjson)')
    expect(html).toContain('1,234 bytes')
    expect(html).toContain('61 bytes')
  })

  it('keeps the name, workflow and queue on one line and shows the whole value in a title', () => {
    for (const value of ['orders', 'nightly_report', 'ts-reports']) {
      const found = new RegExp(`<(?:th|td)[^>]*title="${value}"[^>]*>`).exec(html)
      expect(found, value).not.toBeNull()
      expect(found?.[0], value).toContain('truncate')
      expect(found?.[0], value).not.toContain('whitespace-normal')
      expect(found?.[0], value).not.toContain('overflow-wrap:anywhere')
    }
  })

  it('has an Actions column', () => {
    expect(html).toContain('>Actions</th>')
  })

  it('names a missing queue instead of leaving the cell blank', () => {
    expect(html).toContain('>none</span>')
    expect(html).toContain('ts-reports')
  })
})

describe('the schedule table keeps off-screen rows cheap', () => {
  const html = renderToString(
    <ScheduleTable
      schedules={[
        { ...base, name: 'a', context: { format: 'json', bytes: 1 } },
        { ...base, name: 'b', context: { format: 'json', bytes: 2 } },
      ]}
      controls={controls}
    />,
  )
  const rows = html.match(/<tr[^>]*data-schedule-name="[^"]*"[^>]*>/g) ?? []

  it('skips layout and style of rows outside the viewport, on a table and on a card', () => {
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row).toContain('[content-visibility:auto]')
      expect(row).toContain('sm:[contain-intrinsic-size:auto_5.5rem]')
      expect(row).toContain('max-sm:[contain-intrinsic-size:auto_11rem]')
    }
  })

  it('lays rows out as grids because a table row cannot skip its contents', () => {
    expect(html).toMatch(/<table[^>]*class="[^"]*\bblock\b[^"]*"/)
    expect(html).not.toContain('border-collapse')
    for (const row of rows) {
      expect(row).toContain('sm:grid ')
    }
  })

  it('gives the header row the same columns as every row', () => {
    const columns = /sm:grid-cols-\[[^\]]+\]/.exec(gridTable.row)?.[0]
    expect(columns).toBeDefined()
    expect(gridTable.headRow).toContain(columns as string)
  })

  it('keeps the card layout below 640 px', () => {
    for (const row of rows) {
      expect(row).toContain('max-sm:block')
    }
    expect(html).toContain('max-sm:sr-only')
  })
})

describe('the schedule state', () => {
  it.each(['ACTIVE', 'PAUSED'])('shows %s as a word and an icon', (status) => {
    const html = renderToString(<ScheduleState status={status} />)
    expect(html).toContain(`>${status}</span>`)
    expect(html).toContain('<svg')
  })

  it('shows a state it does not know as its own word with an icon, and does not call it active', () => {
    const html = renderToString(<ScheduleState status="ARCHIVED" />)
    expect(html).toContain('>ARCHIVED</span>')
    expect(html).toContain('<svg')
    expect(html).not.toContain('ACTIVE')
  })
})

describe('the schedule screen states', () => {
  it('says there are no schedules', () => {
    expect(renderToString(<SchedulesEmpty />)).toContain('No schedules')
  })

  it('says why a read failed', () => {
    const html = renderToString(
      <SchedulesError
        error={new ScheduleListError('query_timeout', 'Use a narrower time range.')}
        onRetry={() => undefined}
      />,
    )
    expect(html).toContain('The query took too long')
    expect(html).toContain('Use a narrower time range.')
  })
})

function rowOf(html: string, name: string): string {
  const found = new RegExp(`<tr[^>]*data-schedule-name="${name}"[\\s\\S]*?</tr>`).exec(html)
  if (found === null) {
    throw new Error(`no row ${name}`)
  }
  return found[0]
}

function buttonOf(row: string, action: string): string {
  const found = new RegExp(`<button[^>]*data-schedule-action="${action}"[^>]*>`).exec(row)
  if (found === null) {
    throw new Error(`no ${action} button`)
  }
  return found[0]
}

const rows = [
  {
    ...base,
    name: 'orders',
    application: 'orders-python',
    context: { format: 'pickle' as const, bytes: 40 },
  },
  {
    ...base,
    name: 'billing',
    status: 'PAUSED',
    application: 'billing-typescript',
    context: { format: 'superjson' as const, bytes: 61 },
  },
  {
    ...base,
    name: 'plain',
    application: 'plain-app',
    context: { format: 'json' as const, bytes: 17 },
  },
]

function table(role: 'viewer' | 'operator' | 'admin', schemaVersion: number): string {
  return renderToString(
    <ScheduleTable schedules={rows} controls={{ ...controls, role, schemaVersion }} />,
  )
}

describe('the actions of each schedule row', () => {
  it('offers Pause to an active schedule and Resume to a paused one, not both', () => {
    const html = table('admin', 132)
    expect(rowOf(html, 'orders')).toContain('data-schedule-action="pause"')
    expect(rowOf(html, 'orders')).not.toContain('data-schedule-action="resume"')
    expect(rowOf(html, 'billing')).toContain('data-schedule-action="resume"')
    expect(rowOf(html, 'billing')).not.toContain('data-schedule-action="pause"')
  })

  it('enables every action of a TypeScript schedule for an admin', () => {
    const row = rowOf(table('admin', 132), 'billing')
    for (const action of ['resume', 'trigger', 'backfill', 'update', 'delete']) {
      expect(buttonOf(row, action)).toContain('data-available="true"')
      expect(buttonOf(row, action)).not.toContain('disabled=""')
    }
    expect(row).not.toContain('data-reason=')
  })

  it('keeps Pause, Resume and Delete on a Python schedule and disables the rest with the reason', () => {
    const row = rowOf(table('admin', 132), 'orders')
    expect(buttonOf(row, 'pause')).not.toContain('disabled=""')
    expect(buttonOf(row, 'delete')).not.toContain('disabled=""')
    for (const action of ['trigger', 'backfill', 'update']) {
      expect(buttonOf(row, action)).toContain('disabled=""')
      expect(buttonOf(row, action)).toContain('aria-describedby=')
    }
    expect(row).toContain('data-reason="trigger backfill update"')
    expect(row.match(/data-reason=/g)).toHaveLength(1)
    expect(row.match(/Python pickle/g)).toHaveLength(1)
    expect(row).toContain('Trigger, Backfill and Edit are refused')
    expect(row).toContain('a Python application cannot run a schedule the TypeScript client writes')
  })

  it('disables Trigger, Backfill and Edit, never guessing, when the context format is unclear', () => {
    const row = rowOf(table('admin', 132), 'plain')
    for (const action of ['trigger', 'backfill', 'update']) {
      expect(buttonOf(row, action)).toContain('disabled=""')
    }
    expect(row).toContain('It never guesses.')
    expect(buttonOf(row, 'pause')).not.toContain('disabled=""')
  })

  it('lets an operator pause, resume, trigger and backfill but not edit or delete, saying why once above the table', () => {
    const html = table('operator', 132)
    const row = rowOf(html, 'billing')
    for (const action of ['resume', 'trigger', 'backfill']) {
      expect(buttonOf(row, action)).not.toContain('disabled=""')
    }
    for (const action of ['update', 'delete']) {
      expect(buttonOf(row, action)).toContain('disabled=""')
      expect(buttonOf(row, action)).toContain('aria-describedby=')
    }
    expect(row).not.toContain('data-reason=')
    expect(html.match(/Edit needs the admin role; you are signed in as operator\./g)).toHaveLength(
      1,
    )
    expect(
      html.match(/Delete needs the admin role; you are signed in as operator\./g),
    ).toHaveLength(1)
  })

  it('disables everything for a viewer and says the role reason once per action, not once per row', () => {
    const html = table('viewer', 132)
    for (const name of ['orders', 'billing', 'plain']) {
      for (const button of rowOf(html, name).match(/<button[^>]*data-schedule-action[^>]*>/g) ??
        []) {
        expect(button).toContain('disabled=""')
      }
      expect(rowOf(html, name)).not.toContain('data-reason=')
    }
    expect(
      html.match(/Trigger needs the operator role; you are signed in as viewer\./g),
    ).toHaveLength(1)
  })

  it('disables everything on schema 125 and says the schema reason once above the table', () => {
    const html = table('admin', 125)
    for (const name of ['orders', 'billing', 'plain']) {
      for (const button of rowOf(html, name).match(/<button[^>]*data-schedule-action[^>]*>/g) ??
        []) {
        expect(button).toContain('disabled=""')
      }
      expect(rowOf(html, name)).not.toContain('data-reason=')
    }
    expect(html).toContain('data-table-reasons')
    expect(html).toContain('Actions need DBOS schema 126 or newer; this database is at 125.')
  })

  it('prints the schema reason once for the six actions that share it, and every button points at it', () => {
    const html = table('admin', 125)
    expect(html.match(/Actions need DBOS schema 126 or newer/g)).toHaveLength(1)
    expect(html.match(/data-table-reason="/g)).toHaveLength(1)
    const ids = new Set(
      (html.match(/<button[^>]*data-schedule-action[^>]*>/g) ?? []).map(
        (button) => /aria-describedby="([^"]+)"/.exec(button)?.[1],
      ),
    )
    expect(ids.size).toBe(1)
    expect(html).toContain(`id="${[...ids][0]}"`)
  })

  it('points the three refused buttons at the one reason they share', () => {
    const row = rowOf(table('admin', 132), 'orders')
    const ids = ['trigger', 'backfill', 'update'].map(
      (action) => /aria-describedby="([^"]+)"/.exec(buttonOf(row, action))?.[1],
    )
    expect(new Set(ids).size).toBe(1)
    expect(row).toContain(`id="${ids[0]}"`)
  })

  it('names each button for the schedule it acts on', () => {
    expect(buttonOf(rowOf(table('admin', 132), 'billing'), 'trigger')).toContain(
      'aria-label="Trigger billing"',
    )
  })
})

describe('the shared identifier class', () => {
  it('keeps a name such as dbos-demo on one line from the sm breakpoint up, and the connections name cell uses it', () => {
    expect(identifier).toContain('sm:whitespace-nowrap')
    expect(readFileSync('src/routes/connections.tsx', 'utf8')).toMatch(
      /\$\{identifier\} \$\{cardTable\.title\}/,
    )
  })
})

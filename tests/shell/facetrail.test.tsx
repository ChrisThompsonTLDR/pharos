import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { FacetRail } from '../../src/components/workflows/FacetRail'
import { ActiveFilters, IndexLimitNotice } from '../../src/components/workflows/FilterNotices'
import { ListEmpty } from '../../src/components/workflows/ListStates'
import { scanBoundWords } from '../../src/server/dbos/filters'
import type { FacetValue } from '../../src/server/dbos/read'
import type { FacetOutcome, RailField } from '../../src/server/workflows/facets'

const noop = () => undefined
const plain = (html: string) => html.replaceAll('<!-- -->', '')

function ok(
  values: FacetValue[],
  rest: { more?: boolean; approximate?: boolean; matched?: number; since?: number } = {},
): FacetOutcome {
  const scanned = values.reduce((sum, v) => sum + v.count, 0)
  return {
    state: 'ok',
    values,
    more: rest.more ?? false,
    scanned,
    approximate: rest.approximate ?? false,
    matched: rest.matched ?? scanned,
    scanRows: 250_000,
    scanSince: rest.since ?? null,
  }
}

const value = (v: string | null, count: number, capped = false): FacetValue => ({
  value: v,
  count,
  capped,
})

function facets(overrides: Partial<Record<RailField, FacetOutcome>> = {}) {
  const none = ok([])
  return {
    status: none,
    queue: none,
    name: none,
    applicationVersion: none,
    executor: none,
    user: none,
    ...overrides,
  }
}

function rail(
  data: ReturnType<typeof facets> | null,
  rest: Partial<Parameters<typeof FacetRail>[0]> = {},
) {
  return plain(
    renderToString(
      <FacetRail
        facets={data}
        filters={{}}
        expanded={[]}
        onToggle={noop}
        onExpand={noop}
        onCollapse={noop}
        {...rest}
      />,
    ),
  )
}

describe('the facet rail', () => {
  it('shows status, queue, workflow name, application version, executor and user, each with counts', () => {
    const html = rail(
      facets({
        status: ok([value('ERROR', 12), value('SUCCESS', 10_000, true)]),
        name: ok([value('checkout', 3)]),
      }),
    )
    for (const title of [
      'Status',
      'Queue',
      'Workflow name',
      'Application version',
      'Executor',
      'User',
    ]) {
      expect(html).toContain(`>${title}</h3>`)
    }
    expect(html).toContain('data-facet-value="ERROR" data-count="12"')
    expect(html).toContain('data-facet-value="SUCCESS" data-count="10,000+"')
    expect(html).toContain('data-facet-value="checkout" data-count="3"')
    expect(html).not.toContain('data-facet="application"')
  })

  it('names each facet checkbox with a singular or plural workflow count and the visible status label', () => {
    const html = rail(
      facets({
        status: ok([
          value('MAX_RECOVERY_ATTEMPTS_EXCEEDED', 2),
          value('SUSPENDED', 1),
          value('SUCCESS', 10_000, true),
        ]),
      }),
    )
    expect(html).toContain('aria-label="MAX RETRIES, 2 workflows"')
    expect(html).toContain('aria-label="SUSPENDED, 1 workflow"')
    expect(html).toContain('aria-label="SUCCESS, 10,000+ workflows"')
  })

  it('lets a long facet name wrap inside the rail and keeps its count in a right-aligned column', () => {
    const html = rail(facets({ queue: ok([value('_dbos_internal_queue', 1_414)]) }))
    const label = html.slice(html.indexOf('data-facet-value="_dbos_internal_queue"'))
    expect(label).toContain('min-w-0')
    expect(label).toContain('[overflow-wrap:anywhere]')
    expect(label).toContain('shrink-0')
    expect(label).toContain('min-h-[24px]')
  })

  it('shows a status as an icon and a word, never a color alone', () => {
    const html = rail(facets({ status: ok([value('ERROR', 1)]) }))
    const label = html.slice(html.indexOf('data-facet-value="ERROR"'))
    expect(label).toContain('<svg')
    expect(label).toContain('ERROR')
  })

  it('shows the empty string as "(none)" and an unset value as "(not set)", both clickable', () => {
    const html = rail(facets({ user: ok([value('', 2), value(null, 1), value('ann', 1)]) }))
    expect(html).toMatch(/data-facet-value=""[^>]*data-count="2"/)
    expect(html).toContain('(none)')
    expect(html).toMatch(/data-facet-null="true"[^>]*data-count="1"/)
    expect(html).toContain('(not set)')
    expect(html.match(/type="checkbox"/g)).toHaveLength(3)
  })

  it('offers "Show more" only for a facet that has more values, and "Show fewer" once expanded', () => {
    const many = Array.from({ length: 21 }, (_, i) => value(`name-${i}`, 30 - i))
    const closed = rail(facets({ name: ok(many.slice(0, 20), { more: true }) }))
    expect(closed).toContain('data-facet-more="name"')
    expect(closed).not.toContain('data-facet-more="status"')
    expect(closed).not.toContain('data-facet-fewer')

    const open = rail(facets({ name: ok(many) }), { expanded: ['name'] })
    expect(open).not.toContain('data-facet-more')
    expect(open).toContain('data-facet-fewer="name"')
  })

  it('checks the chosen values and keeps one that matches nothing, so it can be unchecked', () => {
    const html = rail(facets({ queue: ok([value('fast', 2)]) }), {
      filters: { queue: ['fast', 'gone', null] },
    })
    expect(html).toMatch(/data-facet-value="fast"[^>]*>\s*<input[^>]*checked/)
    expect(html).toMatch(/data-facet-value="gone" data-count="0"[^>]*>\s*<input[^>]*checked/)
    expect(html).toMatch(/data-facet-null="true" data-count="0"[^>]*>\s*<input[^>]*checked/)
  })

  it('says so when a facet has no values in the range', () => {
    expect(rail(facets())).toContain('No values in this range.')
  })

  it('says once for the whole rail when counts cover only the newest rows, never passing them off as exact', () => {
    const cut = ok([value('a', 2)], { approximate: true })
    const html = rail(
      facets({
        status: cut,
        queue: cut,
        name: cut,
        applicationVersion: cut,
        executor: cut,
        user: cut,
      }),
    )
    expect(html.match(/data-facet-approximate=/g)).toHaveLength(1)
    expect(html).toContain('data-facet-approximate="rail"')
    expect(html).toContain('Counts are approximate')
    expect(html).toContain('250,000')
    expect(rail(facets({ name: ok([value('a', 2)]) }))).not.toContain('data-facet-approximate')
  })

  it('says that older matches are not counted when the filters match fewer counted workflows than the list holds', () => {
    const cut = ok([], { approximate: true, matched: 0 })
    const all = {
      status: cut,
      queue: cut,
      name: cut,
      applicationVersion: cut,
      executor: cut,
      user: cut,
    }
    const html = rail(all, {
      filters: { queue: ['retired-queue'] },
      total: { count: 5_000, capped: false },
    })
    expect(html).toContain('data-facet-approximate="missed"')
    expect(html).toContain('0 of them match the filters and the search while the list has 5,000')
    expect(html).toContain('Older matches are not counted')
    expect(html).toContain('No values among the counted workflows.')
    expect(html).not.toContain('No values in this range.')
    const queue = html.slice(html.indexOf('data-facet="queue"'))
    expect(queue).toMatch(/data-facet-value="retired-queue"[^>]*>\s*<input[^>]*checked/)
    expect(queue.slice(0, queue.indexOf('</section>'))).not.toContain('data-count')

    const searched = rail(all, { searching: true, total: { count: 10_000, capped: true } })
    expect(searched).toContain('data-facet-approximate="missed"')
    expect(searched).toContain('the list has 10,000+')

    const matching = rail(
      { ...all, status: ok([value('SUCCESS', 7)], { approximate: true, matched: 7 }) },
      { filters: { status: ['SUCCESS'] }, total: { count: 7, capped: false } },
    )
    expect(matching).toContain('data-facet-approximate="rail"')
  })

  it('shows a facet that timed out on its own, keeps the others, and suggests a narrower range', () => {
    const html = rail(
      facets({
        user: { state: 'failed', error: 'query_timeout', message: 'The query ran past 10 s.' },
        name: ok([value('checkout', 3)]),
      }),
      { filters: { user: ['ann'] } },
    )
    expect(html).toContain('data-facet-failed="query_timeout"')
    expect(html).toContain('These counts took too long.')
    expect(html).toContain('Choose a narrower time range.')
    expect(html).toContain('data-facet-value="checkout" data-count="3"')
    const failed = html.slice(
      html.indexOf('data-facet="user"'),
      html.indexOf('data-facet="user"') + 2500,
    )
    expect(failed).toContain('data-facet-value="ann"')
    expect(failed).not.toContain('data-count')
  })

  it('says when the counts as a whole could not be loaded, and when they are still loading', () => {
    expect(rail(null, { failure: 'The server could not be reached.' })).toContain(
      'data-state="facets-failed"',
    )
    expect(rail(null)).toContain('data-state="facets-loading"')
  })

  it('keeps the counts on screen and says they are being updated while a new choice loads', () => {
    const html = rail(facets({ status: ok([value('ERROR', 1)]) }), { updating: true })
    expect(html).toContain('data-state="facets-updating"')
    expect(html).toContain('data-facet-value="ERROR"')
    expect(html).not.toContain('data-state="facets-loading"')
  })

  it('says the counts are out of date when a refresh failed but older counts are still shown', () => {
    const html = rail(facets({ status: ok([value('ERROR', 1)]) }), {
      failure: 'The server could not be reached.',
    })
    expect(html).toContain('data-state="facets-stale"')
    expect(html).toContain('may be out of date')
    expect(html).toContain('The server could not be reached.')
    expect(html).toContain('data-facet-value="ERROR"')
    expect(html).not.toContain('data-state="facets-failed"')
  })
})

describe('the filters in use', () => {
  it('lists each chosen value as text with a way to remove it and a way to clear all', () => {
    const html = plain(
      renderToString(
        <ActiveFilters
          filters={{
            status: ['ERROR'],
            applicationVersion: ['v2'],
            application: ['shop'],
            user: ['', null],
          }}
          onRemove={noop}
          onClear={noop}
        />,
      ),
    )
    expect(html).toContain('status: ERROR')
    expect(html).toContain('application version: v2')
    expect(html).toContain('application: shop')
    expect(html).toContain('user: (none)')
    expect(html).toContain('user: (not set)')
    expect(html).toContain('aria-label="Remove the status filter ERROR"')
    expect(html).toContain('data-action="clear-filters"')
  })

  it('shows nothing when no filter is chosen', () => {
    expect(
      renderToString(<ActiveFilters filters={{ status: [] }} onRemove={noop} onClear={noop} />),
    ).toBe('')
  })
})

describe('the limit for columns without an index', () => {
  const bound = { workflows: 250_000, since: 1_800_000_000_000 }
  const notice = (props: Partial<Parameters<typeof IndexLimitNotice>[0]> = {}) =>
    plain(
      renderToString(
        <IndexLimitNotice
          limitedBy={[]}
          liftedBy={[]}
          bounded={false}
          scan={bound}
          onRecheck={noop}
          rechecking={false}
          recheckError={null}
          {...props}
        />,
      ),
    )

  it('shows the notice and the recheck button before the count is known, without a time', () => {
    const html = notice({
      limitedBy: ['name'],
      bounded: true,
      scan: { workflows: null, since: null },
    })
    expect(html).toContain('covers only the newest workflows of the range')
    expect(html).not.toContain('created since')
    expect(html).toContain('data-action="recheck-indexes"')
  })

  it('says the range was read in full, with the missing index and the recheck button, when nothing was cut', () => {
    const html = notice({ limitedBy: ['name'], bounded: true, scan: null })
    expect(html).toContain('read in full for this range')
    expect(html).toContain('no database index')
    expect(html).not.toContain('covers only')
    expect(html).toContain('data-action="recheck-indexes"')
  })

  it('names the column, says how many workflows it covers and that an index lifts the bound', () => {
    const html = notice({ limitedBy: ['name'], bounded: true })
    expect(html).toContain('workflow name')
    expect(html).toContain(scanBoundWords(bound))
    expect(html).toContain('index')
    expect(html).toContain('pharos_ws_name_created')
    expect(html).toContain('lifts the bound')
    expect(html).toContain('<svg')
  })

  it('offers a recheck of the indexes next to the limit', () => {
    const html = notice({ limitedBy: ['name'], bounded: true })
    expect(html).toContain('data-action="recheck-indexes"')
    expect(html).toContain('Recheck indexes')
  })

  it('says when a filtered column is not limited because its index exists, and still offers the recheck', () => {
    const html = notice({ liftedBy: ['executor'] })
    expect(html).toContain('data-state="index-lifted"')
    expect(html).toContain('executor')
    expect(html).toContain(`not limited to the ${scanBoundWords(bound)}`)
    expect(html).toContain('Recheck indexes')
    expect(html).not.toContain('data-state="index-limit"')
  })

  it('shows both when one filtered column is limited and another is not', () => {
    const html = notice({ limitedBy: ['name'], liftedBy: ['executor'], bounded: true })
    expect(html).toContain('data-state="index-limit"')
    expect(html).toContain('data-state="index-lifted"')
    expect(html.match(/data-action="recheck-indexes"/g)).toHaveLength(1)
  })

  it('shows a recheck in progress and a recheck that failed', () => {
    expect(notice({ limitedBy: ['name'], rechecking: true })).toContain('Rechecking')
    const failed = notice({ limitedBy: ['name'], recheckError: 'The catalog could not be read.' })
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('The catalog could not be read.')
  })

  it('shows nothing when only indexed columns are filtered', () => {
    expect(notice()).toBe('')
  })
})

describe('an empty list caused by filters', () => {
  it('shows the filters that caused it and one way to clear them', () => {
    const html = plain(
      renderToString(
        <ListEmpty
          rangeLabel="in the last 24 hours"
          wider
          filters={{ status: ['ERROR'], user: ['nobody', ''] }}
          onClear={noop}
        />,
      ),
    )
    expect(html).toContain('No workflows match these filters')
    expect(html).toContain('data-empty-filter="status:ERROR"')
    expect(html).toContain('user: nobody')
    expect(html).toContain('user: (none)')
    expect(html).toContain('data-action="clear-filters"')
  })

  it('keeps the range advice when no filter is chosen', () => {
    const html = renderToString(<ListEmpty rangeLabel="in the last 24 hours" wider />)
    expect(html).toContain('Choose a wider time range')
    expect(html).not.toContain('clear-filters')
  })

  it('blames the search, not the time range, when a search found nothing', () => {
    const html = plain(
      renderToString(
        <ListEmpty
          rangeLabel="in the last hour"
          wider
          search={{ text: 'pay', mode: 'contains' }}
          onClearSearch={noop}
        />,
      ),
    )
    expect(html).toContain('No workflows match the search')
    expect(html).toContain('pay')
    expect(html).toContain('data-action="clear-search"')
    expect(html).not.toContain('wider time range')
    expect(html).not.toContain('clear-filters')
  })

  it('names both a search and filters, with a way to clear each', () => {
    const html = plain(
      renderToString(
        <ListEmpty
          rangeLabel="x"
          wider
          filters={{ status: ['ERROR'] }}
          onClear={noop}
          search={{ text: 'pay', mode: 'prefix' }}
          onClearSearch={noop}
        />,
      ),
    )
    expect(html).toContain('and these filters')
    expect(html).toContain('data-action="clear-search"')
    expect(html).toContain('data-action="clear-filters"')
  })

  it('refuses to show a search it cannot clear', () => {
    expect(() =>
      renderToString(<ListEmpty rangeLabel="x" wider search={{ text: 'a', mode: 'prefix' }} />),
    ).toThrow(/clear/)
  })

  it('refuses to show filters it cannot clear', () => {
    expect(() =>
      renderToString(<ListEmpty rangeLabel="x" wider filters={{ status: ['ERROR'] }} />),
    ).toThrow(/clear/)
  })
})

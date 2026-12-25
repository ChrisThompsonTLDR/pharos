import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ListControls, ListOrderNotices } from '../../src/components/workflows/ListControls'
import { scanBoundWords } from '../../src/server/dbos/filters'

const noop = () => undefined
const bound = { workflows: 250_000, since: 1_800_000_000_000 }

describe('the search and sort controls', () => {
  it('offer every sort column and name newest first as the default', () => {
    const html = renderToString(
      <ListControls search={null} sort={null} onSearch={noop} onSort={noop} />,
    )
    for (const label of ['Newest first', 'Status', 'Name', 'Queue', 'Duration', 'Step count']) {
      expect(html).toContain(label)
    }
    expect(html).not.toContain('data-action="sort-direction"')
  })

  it('show the chosen search text, its mode and the sort with its direction', () => {
    const html = renderToString(
      <ListControls
        search={{ text: 'pay', mode: 'contains' }}
        sort={{ field: 'duration', direction: 'asc' }}
        onSearch={noop}
        onSort={noop}
      />,
    )
    expect(html).toContain('value="pay"')
    expect(html).toMatch(/<option[^>]*value="contains"[^>]*selected/)
    expect(html).toMatch(/<option[^>]*value="duration"[^>]*selected/)
    expect(html).toContain('data-action="sort-direction"')
    expect(html).toContain('Sort direction: ascending. Press for descending.')
  })

  it('say in words why a step count sort covers only 1,000 workflows', () => {
    const html = renderToString(
      <ListOrderNotices
        sort={{ field: 'steps', direction: 'desc', cap: 1_000 }}
        containsLimit={null}
      />,
    )
    expect(html).toContain('newest 1,000 matching workflows')
    expect(html).toContain('counts the steps of every workflow')
  })

  it('say a prefix search matches the start of a name or an id', () => {
    const html = renderToString(
      <ListControls search={null} sort={null} onSearch={noop} onSort={noop} />,
    )
    expect(html).toContain('Starts with')
    expect(html).toContain('name or id, case sensitive')
  })
})

describe('the list controls on a phone', () => {
  it('keep the search box in view and put the match mode and sort behind Search options', () => {
    const html = renderToString(
      <ListControls search={null} sort={null} onSearch={noop} onSort={noop} />,
    )
    expect(html).toMatch(/<button[^>]*data-search-options[^>]*aria-expanded="false"/)
    expect(html).toMatch(/<select[^>]*aria-label="Search match"[^>]*max-lg:hidden/)
    expect(html).toMatch(/<select[^>]*aria-label="Sort by"[^>]*max-lg:hidden/)
    expect(html).not.toMatch(/<input[^>]*name="search"[^>]*max-lg:hidden/)
    expect(html).toContain('>Contains</option>')
  })
})

describe('the notices about a sort and a search', () => {
  it('say a sort covers only the newest matching workflows up to the cap', () => {
    const html = renderToString(
      <ListOrderNotices
        sort={{ field: 'name', direction: 'asc', cap: 10_000 }}
        containsLimit={null}
      />,
    )
    expect(html).toContain('data-state="sorted-within"')
    expect(html).toContain('Sorted within the newest 10,000 matching workflows.')
  })

  it('use the cap the server applied', () => {
    const html = renderToString(
      <ListOrderNotices sort={{ field: 'name', direction: 'asc', cap: 30 }} containsLimit={null} />,
    )
    expect(html).toContain('Sorted within the newest 30 matching workflows.')
  })

  it('say contains-search is limited to the last hour and name the recipe that lifts it', () => {
    const html = renderToString(<ListOrderNotices sort={null} containsLimit="no-index" />)
    expect(html).toContain('data-state="contains-limit"')
    expect(html).toContain('limited to the last 1 hour')
    expect(html).toContain('docs/index-recipes.md')
  })

  it('say a text with no trigram is limited and ask for a longer one', () => {
    const html = renderToString(<ListOrderNotices sort={null} containsLimit="no-trigram" />)
    expect(html).toContain('data-state="contains-limit"')
    expect(html).toContain('3 letters (a to z) or digits in a row')
  })

  it('say a sort can move a changing workflow between pages', () => {
    const html = renderToString(
      <ListOrderNotices
        sort={{ field: 'status', direction: 'asc', cap: 10 }}
        containsLimit={null}
      />,
    )
    expect(html).toContain('can move between pages')
  })

  it('say a prefix search covers only the newest rows, why, what lifts it, and that a whole id is found at any range', () => {
    const html = renderToString(
      <ListOrderNotices sort={null} containsLimit={null} searchBounded scan={bound} />,
    )
    expect(html).toContain('data-state="prefix-limit"')
    expect(html).toContain(scanBoundWords(bound))
    expect(html).toContain('text_pattern_ops')
    expect(html).toContain('complete workflow id is found at any range')
  })

  it('say nothing when no limit applies and no sort is chosen', () => {
    expect(renderToString(<ListOrderNotices sort={null} containsLimit={null} />)).toBe('')
  })
})

import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CopyIdControls } from '../../src/components/workflows/CopyId'
import { attemptCopy } from '../../src/workflows/copyId'

const noop = () => undefined

describe('the copy control of a workflow id', () => {
  it('offers a plain Copy at first', () => {
    const html = renderToString(<CopyIdControls id="wf-1" state={{ kind: 'idle' }} onCopy={noop} />)
    expect(html).toContain('aria-label="Copy workflow id"')
    expect(html).not.toContain('data-copy-warning')
  })

  it('answers the first click on an id with a newline with a warning, and does not write the clipboard', async () => {
    const id = 'wf\nrm -rf x'
    const write = vi.fn(async () => undefined)
    const state = await attemptCopy(id, false, write)
    const html = renderToString(<CopyIdControls id={id} state={state} onCopy={noop} />)
    expect(write).not.toHaveBeenCalled()
    expect(html).toMatch(/role="status"[^>]*><span data-copy-warning/)
    expect(html).toContain('<bdi>wf⟨U+000A⟩rm -rf x</bdi>')
    expect(html).toContain('Nothing was copied')
    expect(html).toContain('aria-label="Copy workflow id anyway"')
    expect(html).toContain('Copy anyway</button>')
  })
})

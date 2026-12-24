import { describe, expect, it, vi } from 'vitest'
import { attemptCopy } from './copyId'

describe('copying a workflow id', () => {
  it('writes an ordinary id on the first click', async () => {
    const write = vi.fn(async () => undefined)
    expect(await attemptCopy('wf-1', false, write)).toEqual({ kind: 'copied' })
    expect(write).toHaveBeenCalledExactlyOnceWith('wf-1')
  })

  it('warns about an id with a newline and writes nothing on the first click', async () => {
    const write = vi.fn(async () => undefined)
    expect(await attemptCopy('wf\nrm -rf /', false, write)).toEqual({ kind: 'warn' })
    expect(write).not.toHaveBeenCalled()
  })

  it('writes the id as stored once the warning was confirmed', async () => {
    const write = vi.fn(async () => undefined)
    expect(await attemptCopy('wf\nx', true, write)).toEqual({ kind: 'copied' })
    expect(write).toHaveBeenCalledExactlyOnceWith('wf\nx')
  })

  it('warns about a C1 control, a bidi override and a zero-width character too', async () => {
    const write = vi.fn(async () => undefined)
    const nextLine = String.fromCodePoint(0x85)
    const rlo = String.fromCodePoint(0x202e)
    const zeroWidth = String.fromCodePoint(0x200b)
    expect((await attemptCopy(`a${nextLine}b`, false, write)).kind).toBe('warn')
    expect((await attemptCopy(`a${rlo}b`, false, write)).kind).toBe('warn')
    expect((await attemptCopy(`a${zeroWidth}b`, false, write)).kind).toBe('warn')
    expect(write).not.toHaveBeenCalled()
  })

  it('reports a clipboard failure as it is', async () => {
    const write = vi.fn(async () => {
      throw new Error('denied')
    })
    expect(await attemptCopy('wf-1', false, write)).toEqual({ kind: 'failed', message: 'denied' })
  })
})

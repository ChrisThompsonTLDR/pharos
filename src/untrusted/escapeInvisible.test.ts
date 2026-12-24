import { describe, expect, it } from 'vitest'
import { escapeInvisible, hasInvisible } from './escapeInvisible'

const char = (code: number) => String.fromCodePoint(code)
const rlo = char(0x202e)
const zeroWidthSpace = char(0x200b)
const wordJoiner = char(0x2060)
const byteOrderMark = char(0xfeff)
const isolateStart = char(0x2066)
const isolateEnd = char(0x2069)
const nextLine = char(0x85)
const nul = char(0)
const del = char(0x7f)

describe('escapeInvisible', () => {
  it('leaves ordinary text, including non-Latin letters and emoji, as it is', () => {
    const text = `orders-2024 ${char(0xfc)}ber ${char(0x6ce8)}${char(0x6587)} ${char(0x1f680)}`
    expect(escapeInvisible(text)).toBe(text)
    expect(hasInvisible(text)).toBe(false)
  })

  it('shows a right-to-left override as a visible escape', () => {
    expect(escapeInvisible(`txt.${rlo}gpj`)).toBe('txt.⟨U+202E⟩gpj')
  })

  it('shows zero-width, byte-order-mark and isolate characters', () => {
    expect(escapeInvisible(`a${zeroWidthSpace}b`)).toBe('a⟨U+200B⟩b')
    expect(escapeInvisible(`a${wordJoiner}b${byteOrderMark}c${isolateStart}d${isolateEnd}`)).toBe(
      'a⟨U+2060⟩b⟨U+FEFF⟩c⟨U+2066⟩d⟨U+2069⟩',
    )
  })

  it('shows C0 and C1 controls, newline and delete included', () => {
    expect(escapeInvisible(`a\nb${nul}c${del}d${nextLine}e`)).toBe(
      'a⟨U+000A⟩b⟨U+0000⟩c⟨U+007F⟩d⟨U+0085⟩e',
    )
  })

  it('makes two ids that differ only by an invisible character differ', () => {
    expect(escapeInvisible('wf-1')).not.toBe(escapeInvisible(`wf-${zeroWidthSpace}1`))
    expect(hasInvisible(`wf-${zeroWidthSpace}1`)).toBe(true)
  })
})

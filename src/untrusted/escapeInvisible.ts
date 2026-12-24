const ranges: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x061c, 0x061c],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
]

function isInvisible(code: number): boolean {
  return ranges.some(([first, last]) => code >= first && code <= last)
}

export function hasInvisible(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (isInvisible(text.charCodeAt(index))) {
      return true
    }
  }
  return false
}

export function escapeInvisible(text: string): string {
  let escaped = ''
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    escaped += isInvisible(code)
      ? `⟨U+${code.toString(16).toUpperCase().padStart(4, '0')}⟩`
      : character
  }
  return escaped
}

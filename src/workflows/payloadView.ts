export type JsonView =
  | { kind: 'value'; formatted: string; notes: string | null }
  | { kind: 'unformatted'; reason: string; text: string }
  | { kind: 'invalid'; reason: string; text: string }

export const maxFormatInputBytes = 1_048_576
export const maxFormatDepth = 64
export const maxFormattedChars = 4_194_304

class TooLargeToFormat extends Error {}

const whitespace = new Set([' ', '\t', '\n', '\r'])

function endOfString(text: string, start: number): number {
  let i = start + 1
  while (i < text.length && text[i] !== '"') {
    i += text[i] === '\\' ? 2 : 1
  }
  return Math.min(i + 1, text.length)
}

function endOfValue(text: string, start: number): number {
  const first = text[start]
  if (first === '"') {
    return endOfString(text, start)
  }
  let depth = 0
  let i = start
  while (i < text.length) {
    const c = text[i] as string
    if (c === '"') {
      i = endOfString(text, i)
      continue
    }
    if (c === '{' || c === '[') {
      depth += 1
    } else if (c === '}' || c === ']') {
      if (depth === 0) {
        return i
      }
      depth -= 1
      if (depth === 0) {
        return i + 1
      }
    } else if (depth === 0 && (c === ',' || whitespace.has(c))) {
      return i
    }
    i += 1
  }
  return i
}

function nestingDepth(text: string): number {
  let depth = 0
  let deepest = 0
  let i = 0
  while (i < text.length) {
    const c = text[i] as string
    if (c === '"') {
      i = endOfString(text, i)
      continue
    }
    if (c === '{' || c === '[') {
      depth += 1
      deepest = Math.max(deepest, depth)
    } else if (c === '}' || c === ']') {
      depth -= 1
    }
    i += 1
  }
  return deepest
}

export function prettyJson(text: string, limit = Number.POSITIVE_INFINITY): string {
  JSON.parse(text)
  let out = ''
  let depth = 0
  let i = 0
  const newline = () => `\n${'  '.repeat(depth)}`
  while (i < text.length) {
    if (out.length > limit) {
      throw new TooLargeToFormat()
    }
    const c = text[i] as string
    if (whitespace.has(c)) {
      i += 1
    } else if (c === '"') {
      const end = endOfString(text, i)
      out += text.slice(i, end)
      i = end
    } else if (c === '{' || c === '[') {
      let next = i + 1
      while (whitespace.has(text[next] as string)) {
        next += 1
      }
      if (text[next] === (c === '{' ? '}' : ']')) {
        out += c + text[next]
        i = next + 1
      } else {
        depth += 1
        out += c + newline()
        i += 1
      }
    } else if (c === '}' || c === ']') {
      depth -= 1
      out += newline() + c
      i += 1
    } else if (c === ',') {
      out += `,${newline()}`
      i += 1
    } else if (c === ':') {
      out += ': '
      i += 1
    } else {
      const end = endOfValue(text, i)
      out += text.slice(i, end)
      i = end
    }
  }
  return out
}

function topLevelMembers(text: string): Map<string, string> {
  const members = new Map<string, string>()
  let i = text.indexOf('{') + 1
  for (;;) {
    while (whitespace.has(text[i] as string) || text[i] === ',') {
      i += 1
    }
    if (text[i] !== '"') {
      return members
    }
    const keyEnd = endOfString(text, i)
    const key = JSON.parse(text.slice(i, keyEnd)) as string
    i = keyEnd
    while (whitespace.has(text[i] as string) || text[i] === ':') {
      i += 1
    }
    const valueEnd = endOfValue(text, i)
    members.set(key, text.slice(i, valueEnd))
    i = valueEnd
  }
}

function invalid(reason: string, text: string): JsonView {
  return { kind: 'invalid', reason, text }
}

function unformatted(reason: string, text: string): JsonView {
  return { kind: 'unformatted', reason, text }
}

function formatted(text: string): string {
  return prettyJson(text, maxFormattedChars)
}

function formatView(serialization: string, text: string): JsonView {
  const whole = formatted(text)
  if (serialization !== 'js_superjson') {
    return { kind: 'value', formatted: whole, notes: null }
  }
  if (!whole.startsWith('{')) {
    return invalid('The stored JSON is not a TypeScript default (superjson) document.', text)
  }
  const members = topLevelMembers(text)
  const value = members.get('json')
  if (value === undefined || members.get('__dbos_serializer') !== '"superjson"') {
    return invalid('The stored JSON is not a TypeScript default (superjson) document.', text)
  }
  const meta = members.get('meta')
  return {
    kind: 'value',
    formatted: formatted(value),
    notes: meta === undefined || meta.replaceAll(/\s/g, '') === '{}' ? null : formatted(meta),
  }
}

export function viewJsonPayload(serialization: string, text: string): JsonView {
  if (text.length > maxFormatInputBytes) {
    return unformatted('This payload is over 1 MiB, so it is shown as stored, not formatted.', text)
  }
  if (nestingDepth(text) > maxFormatDepth) {
    return unformatted(
      `This payload is nested too deeply to format (over ${maxFormatDepth} levels), so it is shown as stored.`,
      text,
    )
  }
  try {
    return formatView(serialization, text)
  } catch (error) {
    if (error instanceof TooLargeToFormat) {
      return unformatted(
        'This payload is too large to format once indented, so it is shown as stored.',
        text,
      )
    }
    if (error instanceof SyntaxError) {
      return invalid('The stored text is not valid JSON.', text)
    }
    throw error
  }
}

const failedStatuses = new Set(['ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'])
const unfinishedStatuses = new Set(['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED'])

export function emptyOutputWords(status: string): string {
  if (unfinishedStatuses.has(status)) {
    return 'No output yet: the workflow has not finished.'
  }
  if (failedStatuses.has(status)) {
    return 'No output: the workflow failed. The error is shown below.'
  }
  if (status === 'CANCELLED') {
    return 'No output: the workflow was canceled before it finished.'
  }
  return 'No output is stored for this workflow.'
}

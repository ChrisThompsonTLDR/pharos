export const maxPortableChars = 1_048_576

export const namedArgumentsNote =
  'These are named arguments. A Python workflow reads them as keywords, but a TypeScript workflow ignores named arguments and runs with none. To pass one object to a TypeScript workflow, wrap it as [{...}].'

export class PortableJsonError extends Error {}

export type PortableArguments = {
  positional: unknown[]
  named: Record<string, unknown> | undefined
}

type Part = { noun: string; verb: string; holds: string; example: string; hint: string }

const argumentsPart: Part = {
  noun: 'The arguments',
  verb: 'are',
  holds: 'hold',
  example: 'Type a JSON array such as [] or [1, "two"].',
  hint: '',
}

const messagePart: Part = {
  noun: 'The message',
  verb: 'is',
  holds: 'holds',
  example: 'Type a JSON value such as "hello" or {"ok": true}.',
  hint: ' A word needs quotes, as in "hello".',
}

const contextPart: Part = {
  noun: 'The context',
  verb: 'is',
  holds: 'holds',
  example: 'Type a JSON value such as {"audience": "ops"} or null.',
  hint: ' A word needs quotes, as in "ops".',
}

export const scheduleContextNote =
  'A schedule has no argument list. Its TypeScript workflow receives the scheduled time and this one context value, so named arguments do not exist here; a JSON object is passed as one object.'

function parseJson(text: string, part: Part): unknown {
  if (text.trim() === '') {
    throw new PortableJsonError(`${part.noun} ${part.verb} empty. ${part.example}`)
  }
  if (text.length > maxPortableChars) {
    throw new PortableJsonError(
      `${part.noun} ${part.verb} longer than ${maxPortableChars.toLocaleString('en-US')} characters, which is more than one request may carry.`,
    )
  }
  const exactNumbers = (_key: string, value: unknown): unknown => {
    if (typeof value !== 'number') {
      return value
    }
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      throw new PortableJsonError(
        `${part.noun} ${part.holds} a number that is too large to keep exactly, so it would be rounded; send it as a string instead.`,
      )
    }
    return value
  }
  try {
    return JSON.parse(text, exactNumbers)
  } catch (error) {
    if (error instanceof PortableJsonError) {
      throw error
    }
    const reason = error instanceof Error ? error.message : String(error)
    throw new PortableJsonError(`${part.noun} ${part.verb} not valid JSON: ${reason}.${part.hint}`)
  }
}

export function parsePortableArguments(text: string): PortableArguments {
  const value = parseJson(text, argumentsPart)
  if (Array.isArray(value)) {
    return { positional: value, named: undefined }
  }
  if (typeof value === 'object' && value !== null) {
    return { positional: [], named: value as Record<string, unknown> }
  }
  throw new PortableJsonError(
    'The arguments must be a JSON array of positional arguments such as [7], or a JSON object of named arguments; a single value has to be wrapped in [ ].',
  )
}

export function parsePortableMessage(text: string): unknown {
  return parseJson(text, messagePart)
}

export function parsePortableContext(text: string): unknown {
  return parseJson(text, contextPart)
}

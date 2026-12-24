export type StoredError = {
  error: string | null
  errorBytes: number | null
  serialization: string | null
}

export type ErrorView =
  | { kind: 'none' }
  | { kind: 'message'; name: string | null; message: string }
  | { kind: 'pickled'; bytes: number }
  | { kind: 'too-large'; bytes: number }
  | { kind: 'text'; text: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(stored: string, serialization: string): ErrorView {
  let parsed: unknown
  try {
    parsed = JSON.parse(stored)
  } catch {
    return { kind: 'text', text: stored }
  }
  const body = serialization === 'js_superjson' && isRecord(parsed) ? parsed.json : parsed
  if (isRecord(body) && typeof body.message === 'string') {
    return {
      kind: 'message',
      name: typeof body.name === 'string' ? body.name : null,
      message: body.message,
    }
  }
  return { kind: 'text', text: stored }
}

export function describeError(stored: StoredError): ErrorView {
  if (stored.error === null) {
    return stored.errorBytes === null || stored.errorBytes === 0
      ? { kind: 'none' }
      : { kind: 'too-large', bytes: stored.errorBytes }
  }
  if (stored.errorBytes === null) {
    throw new Error('the stored error came without its size')
  }
  if (stored.serialization === 'py_pickle') {
    return { kind: 'pickled', bytes: stored.errorBytes }
  }
  if (stored.serialization === 'js_superjson' || stored.serialization === 'portable_json') {
    return messageOf(stored.error, stored.serialization)
  }
  return { kind: 'text', text: stored.error }
}

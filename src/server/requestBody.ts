import { classify } from './auth/policy'

export const maxPublicBodyBytes = 65_536
export const maxBodyBytes = 16_777_216

export class BodyTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`a request body may be at most ${limitBytes.toLocaleString('en-US')} bytes here`)
    this.name = 'BodyTooLargeError'
  }
}

export class InvalidJsonBodyError extends Error {
  constructor() {
    super('the request body must be JSON')
    this.name = 'InvalidJsonBodyError'
  }
}

export function bodyLimitFor(request: Request): number {
  const requirement = classify(request.method, new URL(request.url).pathname)
  return 'public' in requirement ? maxPublicBodyBytes : maxBodyBytes
}

export function isBodyTooLarge(error: unknown): error is BodyTooLargeError {
  return (
    error instanceof Error &&
    error.name === 'BodyTooLargeError' &&
    typeof (error as Partial<BodyTooLargeError>).limitBytes === 'number'
  )
}

export function bodyTooLargeResponse(error: BodyTooLargeError): Response {
  return Response.json(
    { error: 'body_too_large', message: error.message },
    { status: 413, headers: { 'cache-control': 'no-store' } },
  )
}

async function readBytes(request: Request, limit: number): Promise<Uint8Array> {
  if (request.body === null) {
    return new Uint8Array(0)
  }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      throw new BodyTooLargeError(limit)
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

const jsonContentType = /^application\/json\s*(;|$)/i

export async function readJsonBody(request: Request): Promise<unknown> {
  const bytes = await readBytes(request, bodyLimitFor(request))
  if (bytes.byteLength > 0 && !jsonContentType.test(request.headers.get('content-type') ?? '')) {
    throw new InvalidJsonBodyError()
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new InvalidJsonBodyError()
  }
}

export function nullWhenNotJson(error: unknown): null {
  if (error instanceof InvalidJsonBodyError) {
    return null
  }
  throw error
}

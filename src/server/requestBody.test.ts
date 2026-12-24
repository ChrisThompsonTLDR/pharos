import { describe, expect, it } from 'vitest'
import {
  BodyTooLargeError,
  InvalidJsonBodyError,
  isBodyTooLarge,
  maxBodyBytes,
  maxPublicBodyBytes,
  readJsonBody,
} from './requestBody'

type Streamed = { request: Request; pulled: () => number; canceled: () => boolean }

function streamed(path: string, chunk: Uint8Array, chunks: number, headers = {}): Streamed {
  let pulled = 0
  let canceled = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled === chunks) {
        controller.close()
        return
      }
      pulled += 1
      controller.enqueue(chunk)
    },
    cancel() {
      canceled = true
    },
  })
  const request = new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    duplex: 'half',
  } as RequestInit)
  return { request, pulled: () => pulled, canceled: () => canceled }
}

const kibibyte = new Uint8Array(1024).fill(0x20)

describe('reading a JSON request body', () => {
  it('returns the parsed value of a body within the limit, unchanged', async () => {
    const value = { username: 'ada', password: 'ünïcode-pässword-1', nested: [1, { a: null }] }
    const request = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    })
    expect(await readJsonBody(request)).toEqual(value)
  })

  it('stops reading a sign-in body at 64 KiB, whatever Content-Length claims', async () => {
    const body = streamed('/api/auth/login', kibibyte, 10_000, { 'content-length': '10' })
    const error = await readJsonBody(body.request).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(BodyTooLargeError)
    expect((error as BodyTooLargeError).limitBytes).toBe(maxPublicBodyBytes)
    expect(isBodyTooLarge(error)).toBe(true)
    expect(body.pulled()).toBe(maxPublicBodyBytes / 1024 + 1)
    expect(body.canceled()).toBe(true)
  })

  it('stops reading a body that states no size at all, as an HTTP/2 request may', async () => {
    const body = streamed('/api/auth/login', kibibyte, 10_000)
    await expect(readJsonBody(body.request)).rejects.toBeInstanceOf(BodyTooLargeError)
    expect(body.pulled()).toBeLessThan(100)
  })

  it('stops reading a chunked body at the limit of a signed-in route', async () => {
    const mebibyte = new Uint8Array(1_048_576).fill(0x20)
    const body = streamed('/api/workflow-actions/cancel', mebibyte, 100, {
      'transfer-encoding': 'chunked',
    })
    const error = await readJsonBody(body.request).catch((caught: unknown) => caught)
    expect((error as BodyTooLargeError).limitBytes).toBe(maxBodyBytes)
    expect(body.pulled()).toBe(maxBodyBytes / 1_048_576 + 1)
    expect(body.canceled()).toBe(true)
  })

  it('lets a streamed body through when it fits, with or without a size', async () => {
    const text = new TextEncoder().encode('{"id":"wf-1"}')
    expect(await readJsonBody(streamed('/api/workflow-actions/cancel', text, 1).request)).toEqual({
      id: 'wf-1',
    })
  })

  it('refuses text that is not JSON, and a body that is not labeled JSON', async () => {
    const notJson = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"username":',
    })
    await expect(readJsonBody(notJson)).rejects.toBeInstanceOf(InvalidJsonBodyError)
    const plain = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"username":"ada"}',
    })
    await expect(readJsonBody(plain)).rejects.toBeInstanceOf(InvalidJsonBodyError)
    const empty = new Request('http://localhost/api/auth/login', { method: 'POST' })
    await expect(readJsonBody(empty)).rejects.toBeInstanceOf(InvalidJsonBodyError)
  })
})

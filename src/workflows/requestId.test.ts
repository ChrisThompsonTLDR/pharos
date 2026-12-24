import { describe, expect, it } from 'vitest'
import { newRequestId } from './requestId'

describe('the request id a form makes for each confirmation', () => {
  it('is a version 4 UUID', () => {
    expect(newRequestId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
  })

  it('is different every time', () => {
    expect(new Set(Array.from({ length: 50 }, newRequestId)).size).toBe(50)
  })
})

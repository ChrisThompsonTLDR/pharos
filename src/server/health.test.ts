import { describe, expect, it } from 'vitest'
import { version } from '../../package.json'
import { createHealth } from './health'

describe('health', () => {
  it('answers 503 until the server is marked ready', () => {
    const health = createHealth()
    expect(health.check()).toEqual({ status: 503, body: { status: 'starting', version } })
  })

  it('answers 200 once the server is marked ready', () => {
    const health = createHealth()
    health.markReady()
    expect(health.check()).toEqual({ status: 200, body: { status: 'ok', version } })
  })

  it('keeps separate state per instance', () => {
    const ready = createHealth()
    const starting = createHealth()
    ready.markReady()
    expect(starting.check().status).toBe(503)
  })

  it('reports the version in package.json, which the release sets to the tag', () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(createHealth().check().body.version).toBe(version)
    expect(createHealth('9.8.7').check().body.version).toBe('9.8.7')
  })
})

import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { exemptFromGate, needsGate } from './gatePolicy'

const routes = join(import.meta.dirname, '..', 'routes')

function pagePaths(): string[] {
  return readdirSync(routes, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.startsWith('__'))
    .map((entry) => {
      const name = entry.name.replace(/\.tsx?$/, '')
      return name === 'index' ? '/' : `/${name}`
    })
}

describe('the schema gate is on by default', () => {
  it('finds the page routes of the app', () => {
    expect(pagePaths()).toEqual(
      expect.arrayContaining(['/', '/workflows', '/connections', '/login']),
    )
  })

  it('exempts exactly login, connections, users and health, and gates every other page route', () => {
    for (const path of pagePaths()) {
      expect(needsGate(path), path).toBe(!exemptFromGate.has(path))
    }
    expect([...exemptFromGate].sort()).toEqual(['/connections', '/health', '/login', '/users'])
  })

  it.each([
    '/',
    '/workflows',
    '/Workflows',
    '/workflows/',
    '/workflows/abc',
    '//queues',
    '/audit-log',
    '/new-screen',
    '/x/connections',
  ])('gates %s', (path) => {
    expect(needsGate(path)).toBe(true)
  })

  it.each([
    '/login',
    '/connections',
    '/connections/',
    '/Connections',
    '/CONNECTIONS/1',
    '/users',
    '/health',
  ])('does not gate %s', (path) => {
    expect(needsGate(path)).toBe(false)
  })
})

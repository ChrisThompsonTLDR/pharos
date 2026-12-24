import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { notScreens, screens } from '../tests/e2e/screens'

const root = join(import.meta.dirname, '..')

function pageRoutes(): string[] {
  const tree = readFileSync(join(root, 'src/routeTree.gen.ts'), 'utf8')
  const found = [...tree.matchAll(/path: '([^']+)',\n\s+getParentRoute: \(\) => rootRouteImport/g)]
  return found.map((match) => match[1] as string).filter((path) => !path.startsWith('/api/'))
}

describe('the screen list of the browser sweeps', () => {
  it('reads the page routes from the generated route tree', () => {
    expect(pageRoutes()).toContain('/workflows')
    expect(pageRoutes().length).toBeGreaterThan(8)
  })

  it.each(pageRoutes())('has an entry for the route %s or says why it is not a screen', (route) => {
    const listed = screens.some((screen) => screen.route === route)
    const excused = notScreens[route] !== undefined
    expect(listed || excused, `${route} is neither in screens nor in notScreens`).toBe(true)
    expect(listed && excused, `${route} is both a screen and excused`).toBe(false)
  })

  it('lists no route the tree does not have', () => {
    const routes = new Set(pageRoutes())
    for (const screen of screens) expect(routes.has(screen.route), screen.route).toBe(true)
    for (const route of Object.keys(notScreens)) expect(routes.has(route), route).toBe(true)
  })

  it('names every screen once', () => {
    const names = screens.map((screen) => screen.name)
    expect(new Set(names).size).toBe(names.length)
  })
})

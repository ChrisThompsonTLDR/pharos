import { expect, type Page, test } from '@playwright/test'
import { measureLayout } from './layout-findings.ts'
import { openScreen, prepareScreenData, type ScreenData, signIn } from './screen-data.ts'
import { screens } from './screens.ts'
import { pgIndependent } from './spec-set.ts'
import { loadStack } from './support.ts'

const sizes = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
] as const

/**
 * A finding that is a known defect with its own ticket. The key is `<width> | <screen> | <kind> | <what>`
 * exactly as the failure message prints it. A known entry that no longer fails in the newest
 * supported project fails the test, so the list cannot go stale.
 */
const knownFailures: Record<string, number> = {}

let data: ScreenData

test.beforeAll(async () => {
  data = await prepareScreenData('narrow')
})

test.afterAll(async () => {
  await data.cleanUp()
})

const needsActions = new Set(['The bulk actions', 'The delete confirmation of a workflow'])

/** Controls that a screen shows only after a press, so the walk of the screens does not see them. */
const openedControls: Record<string, (page: Page) => Promise<void>> = {
  'The filter rail': async (page) => {
    await page.goto('/workflows')
    await page.getByRole('button', { name: 'Filters', exact: true }).click()
    await expect(page.locator('[data-facet-value]').first()).toBeVisible()
  },
  'The search options and the menu of new work': async (page) => {
    await page.goto('/workflows')
    await page.locator('[data-search-options]').click()
    await page.locator('[data-create-menu]').click()
    await expect(page.locator('[data-create="enqueue"]')).toBeVisible()
  },
  'The bulk actions': async (page) => {
    await page.goto('/workflows')
    await page.locator('[data-select-workflow]:enabled').first().check()
    await expect(page.locator('[data-clear-selection]')).toBeVisible()
  },
  'The delete confirmation of a workflow': async (page) => {
    await page.goto(`/workflows?workflow=${data.selectedWorkflow}`)
    await page.locator('[data-action="delete"]').click()
    await expect(page.getByRole('alertdialog')).toBeVisible()
  },
  'The connection form': async (page) => {
    await page.goto('/connections')
    await page.getByRole('button', { name: 'Add connection' }).click()
    await expect(page.getByRole('form', { name: 'Add connection' })).toBeVisible()
  },
}

for (const { width, height } of sizes) {
  test.describe(`${width} x ${height}`, { tag: pgIndependent }, () => {
    test.use({ viewport: { width, height } })

    // A known entry names its screen, so each screen test checks the entries of its own screen:
    // the stale check holds per screen, and no state has to survive between tests or a worker restart.
    // This test keeps an entry for a screen that no longer exists from going unnoticed.
    test('every known failure names a screen that exists', () => {
      const names = new Set(screens.map((screen) => screen.name))
      const orphans = Object.keys(knownFailures).filter((line) => {
        const [lineWidth, name] = line.split(' | ')
        return lineWidth === String(width) && !names.has(name ?? '')
      })
      expect(orphans, `known failures for a missing screen:\n${orphans.join('\n')}`).toEqual([])
    })

    for (const screen of screens) {
      test(`${screen.name} does not scroll sideways, clip text or have a small touch target`, async ({
        page,
      }) => {
        // One screen is a sign-in, one page load that waits for the network to go idle, and one
        // in-page measurement, about 5 s on an idle runner. The walk of ~15 screens used to get
        // 120 s (8 s a screen); 60 s keeps that margin plus headroom for a starved runner.
        test.setTimeout(60_000)
        if (screen.signedOut !== true) await signIn(page)
        await openScreen(page, screen, data)
        const failing = new Set<string>()
        for (const finding of await measureLayout(page)) {
          failing.add(`${width} | ${screen.name} | ${finding.kind} | ${finding.what}`)
        }
        const unknown = [...failing].filter((line) => knownFailures[line] === undefined)
        // The projects run different fixtures, and a screen can show a control in one and not in
        // another, so a known entry is only stale when the newest supported fixture no longer shows it.
        const newest =
          test.info().project.name === `ui-supported-${loadStack().newestSupportedFixtureId}`
        const ownPrefix = `${width} | ${screen.name} | `
        const fixed = newest
          ? Object.keys(knownFailures).filter(
              (line) => line.startsWith(ownPrefix) && !failing.has(line),
            )
          : []
        expect(unknown, `new findings:\n${unknown.join('\n')}`).toEqual([])
        expect(
          fixed,
          `known failures that no longer fail, remove them:\n${fixed.join('\n')}`,
        ).toEqual([])
      })
    }

    for (const [name, open] of Object.entries(openedControls)) {
      test(`${name} has no small touch target when open`, async ({ page }) => {
        // Below schema 126 the actions are off, so these controls cannot be opened.
        test.skip(
          needsActions.has(name) && data.fixture.schemaVersion < 126,
          'actions need DBOS schema 126 or newer',
        )
        await signIn(page)
        await open(page)
        const small = (await measureLayout(page)).filter((found) => found.kind === 'touch target')
        expect(small.map((found) => found.what)).toEqual([])
      })
    }
  })
}

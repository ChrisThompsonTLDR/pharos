import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'
import { openScreen, prepareScreenData, type ScreenData, signIn } from './screen-data.ts'
import { screens } from './screens.ts'
import { pgIndependent } from './spec-set.ts'

/*
 * The scan uses @axe-core/playwright 4.14.1 (axe-core 4.11 line) with its default rule set, which
 * is every non-experimental rule: the WCAG A and AA rules and the best-practice rules. Rules are
 * switched off only through `disabledRules` below, each with a reason and a ticket number.
 */
const disabledRules: Record<string, string> = {}

const combinations = [
  { scheme: 'light', width: 1440, height: 900 },
  { scheme: 'dark', width: 1440, height: 900 },
  { scheme: 'light', width: 390, height: 844 },
  { scheme: 'dark', width: 390, height: 844 },
] as const

let data: ScreenData

test.beforeAll(async () => {
  data = await prepareScreenData('axe')
})

test.afterAll(async () => {
  await data.cleanUp()
})

type Found = { id: string; impact?: string | null; help: string; nodes: { target: unknown }[] }

function describeViolation(v: Found): string {
  const targets = v.nodes.map((node) => String(node.target)).slice(0, 5)
  return `${v.id} (${v.impact}): ${v.help}; ${v.nodes.length} element(s), e.g. ${targets.join(' | ')}`
}

async function scan(page: Page): Promise<Found[]> {
  const builder = new AxeBuilder({ page })
  const rules = Object.keys(disabledRules)
  if (rules.length > 0) builder.disableRules(rules)
  return (await builder.analyze()).violations
}

for (const { scheme, width, height } of combinations) {
  test.describe(`${scheme} theme at ${width} px`, { tag: pgIndependent }, () => {
    test.use({ colorScheme: scheme, viewport: { width, height } })

    for (const screen of screens) {
      test(`${screen.name} has no serious or critical accessibility violation`, async ({
        page,
      }) => {
        // One screen is a sign-in (a few seconds), one page load that waits for the network to go
        // idle, and one axe analysis, about 5 s on an idle runner. The walk of ~15 screens used to
        // get 120 s (8 s a screen); 60 s keeps that margin plus headroom for a starved runner.
        test.setTimeout(60_000)
        if (screen.signedOut !== true) await signIn(page)
        await openScreen(page, screen, data)
        const blocking: string[] = []
        const minor: string[] = []
        for (const violation of await scan(page)) {
          const line = `${screen.name}: ${describeViolation(violation)}`
          if (violation.impact === 'serious' || violation.impact === 'critical') blocking.push(line)
          else minor.push(line)
        }
        if (minor.length > 0) {
          console.log(`moderate and minor findings, ${scheme} at ${width} px:\n${minor.join('\n')}`)
          test
            .info()
            .annotations.push(...minor.map((line) => ({ type: 'axe-minor', description: line })))
        }
        expect(blocking, blocking.join('\n')).toEqual([])
      })
    }

    test('no status carries its meaning by color alone', async ({ page }) => {
      await signIn(page)
      // The list is newest first and holds one page of 50. The fixture's own workflows (a 300-child
      // fan-out among them) can be newer than the seeded ones, which push the oldest seeded card off
      // the first page. Filtering by the seeded name keeps exactly the eight seeded workflows, one per status.
      await page.goto(`/workflows?name=${encodeURIComponent(`screens.${data.tag}`)}`)
      await expect(page.locator('h1').first()).toBeVisible()
      // TanStack Router puts data-status="active" on the current link, so the badges are those inside a card.
      // Wait for each seeded workflow's own card so a missing status fails by name.
      for (const status of [
        'SUCCESS',
        'ERROR',
        'PENDING',
        'ENQUEUED',
        'DELAYED',
        'CANCELLED',
        'SUSPENDED',
        'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
      ]) {
        const card = `[data-workflow-id="screen-${data.tag}-${status.toLowerCase()}"]`
        await expect(
          page.locator(`${card} [data-status="${status}"]`),
          `the list shows a ${status} badge`,
        ).toBeVisible()
      }
      const badges = page.locator('[data-workflow-id] [data-status]')
      const found = await badges.evaluateAll((nodes) =>
        nodes.map((node) => ({
          status: node.getAttribute('data-status'),
          icon: node.querySelector('svg') !== null,
          word: (node.textContent ?? '').trim(),
        })),
      )
      for (const badge of found) {
        expect(badge.icon, `${badge.status} has an icon`).toBe(true)
        expect(badge.word.length, `${badge.status} has a word`).toBeGreaterThan(0)
      }
    })
  })
}

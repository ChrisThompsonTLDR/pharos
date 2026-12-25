import { expect, type Locator, type Page } from '@playwright/test'

export const isFocused = (target: Locator) =>
  target.first().evaluate((node) => node === document.activeElement)

/** Moves focus the way a person does: with Tab, from wherever focus is now. */
export async function tabTo(page: Page, target: Locator, limit = 250): Promise<void> {
  await expect(target.first()).toBeVisible()
  for (let step = 0; step <= limit; step++) {
    if (await isFocused(target)) return
    await page.keyboard.press('Tab')
  }
  throw new Error(`Tab did not reach ${target} within ${limit} presses`)
}

export async function tabBackTo(page: Page, target: Locator, limit = 250): Promise<void> {
  await expect(target.first()).toBeVisible()
  for (let step = 0; step <= limit; step++) {
    if (await isFocused(target)) return
    await page.keyboard.press('Shift+Tab')
  }
  throw new Error(`Shift+Tab did not reach ${target} within ${limit} presses`)
}

type Stop = { label: string; again: boolean } | null

function currentStop(page: Page): Promise<Stop> {
  return page.evaluate(() => {
    const store = window as unknown as { lastStop?: Element }
    const el = document.activeElement
    if (el === null || el === document.body || el === document.documentElement) return null
    const again = store.lastStop === el
    store.lastStop = el
    const text = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim()
    const wrapper = el.closest('label')?.cloneNode(true) as HTMLElement | undefined
    for (const control of wrapper?.querySelectorAll('select, input, textarea') ?? []) {
      control.remove()
    }
    const card = el.getAttribute('data-workflow-id')
    const label =
      card === null
        ? text(el.getAttribute('aria-label')) ||
          text(wrapper?.textContent) ||
          text(el.textContent) ||
          el.tagName.toLowerCase()
        : `Open ${card}`
    return { label, again }
  })
}

/**
 * Tabs from the top of a freshly loaded page until focus leaves it, and fails when it never does.
 * A date field takes one Tab per part, so repeated stops on one element count once.
 */
export async function tabCycle(page: Page, limit = 600): Promise<string[]> {
  const stops: string[] = []
  for (let step = 0; step < limit; step++) {
    await page.keyboard.press('Tab')
    const stop = await currentStop(page)
    if (stop === null) return stops
    if (!stop.again) stops.push(stop.label)
  }
  throw new Error(`keyboard trap: focus did not leave the page in ${limit} Tab presses`)
}

/** A text is one stop with exactly that label. A pattern is any number of stops, for data rows. */
export type ExpectedStops = readonly (string | RegExp)[]

export function expectTabOrder(stops: readonly string[], expected: ExpectedStops) {
  let at = 0
  for (const want of expected) {
    if (typeof want === 'string') {
      expect(stops[at], `stop ${at + 1} of the Tab order:\n${stops.join('\n')}`).toBe(want)
      at += 1
    } else {
      while (at < stops.length && want.test(stops[at] as string)) at += 1
    }
  }
  expect(stops.slice(at), 'stops after the expected Tab order').toEqual([])
}

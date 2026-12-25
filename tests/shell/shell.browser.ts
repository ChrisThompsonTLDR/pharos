import { expect, type Page, test } from '@playwright/test'

const themes = {
  light: {
    scheme: 'light',
    bg: 'rgb(246, 247, 249)',
    surface: 'rgb(255, 255, 255)',
    text: 'rgb(20, 24, 31)',
  },
  dark: {
    scheme: 'dark',
    bg: 'rgb(15, 18, 24)',
    surface: 'rgb(23, 27, 36)',
    text: 'rgb(232, 235, 242)',
  },
} as const
const widths = [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
] as const

const screens = [
  '/',
  '/queues',
  '/schedules',
  '/executors',
  '/audit-log',
  '/connections',
  '/users',
  '/design',
]

async function horizontalOverflow(page: Page) {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
}

for (const [themeName, theme] of Object.entries(themes)) {
  for (const size of widths) {
    test.describe(`${themeName} theme at ${size.name} px`, () => {
      test.use({
        colorScheme: theme.scheme,
        viewport: { width: size.width, height: size.height },
      })

      test('the shell follows the system theme and never scrolls sideways', async ({
        page,
      }, testInfo) => {
        await page.goto('/')
        await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible()

        const colors = await page.evaluate(() => ({
          body: getComputedStyle(document.body).backgroundColor,
          text: getComputedStyle(document.body).color,
          header: getComputedStyle(document.querySelector('header') as Element).backgroundColor,
          font: getComputedStyle(document.body).fontFamily,
          size: getComputedStyle(document.body).fontSize,
        }))
        expect(colors.body).toBe(theme.bg)
        expect(colors.text).toBe(theme.text)
        expect(colors.header).toBe(theme.surface)
        expect(colors.font).toMatch(/^ui-sans-serif/)
        expect(colors.size).toBe('14px')

        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)

        const header = page.getByRole('banner')
        if (size.width < 640) {
          const box = await header.boundingBox()
          expect(box?.height).toBeLessThanOrEqual(56)
          for (const chip of await header.locator('.rounded-full:not(:has(select))').all()) {
            const lines = await chip.evaluate((node) => {
              const content = document.createRange()
              content.selectNodeContents(node)
              return (
                content.getBoundingClientRect().height /
                parseFloat(getComputedStyle(node).lineHeight)
              )
            })
            expect(lines).toBeLessThan(2)
          }
          await expect(header.getByLabel('Application')).toBeHidden()
          await header.getByRole('button', { name: 'Menu' }).click()

          const tabs = page.getByRole('navigation', { name: 'Sections' })
          await expect(page.getByRole('link', { name: 'Executors' })).toBeAttached()
          await page.getByRole('link', { name: 'Executors' }).scrollIntoViewIfNeeded()
          await expect(page.getByRole('link', { name: 'Executors' })).toBeInViewport({ ratio: 1 })
          await tabs.evaluate((node) => node.scrollTo({ left: 0 }))
        }
        await expect(header.getByLabel('Connection')).toBeVisible()
        await expect(header.getByLabel('Application')).toBeVisible()
        await expect(header.getByLabel('Time range')).toBeVisible()
        await expect(header.getByText('every 5 s')).toBeVisible()
        await expect(header.getByText('anonymous · admin')).toBeVisible()
        for (const label of ['Overview', 'Workflows', 'Queues', 'Schedules', 'Executors']) {
          await expect(page.getByRole('link', { name: label })).toBeVisible()
        }

        await testInfo.attach(`shell-${themeName}-${size.name}`, {
          body: await page.screenshot({ fullPage: true }),
          contentType: 'image/png',
        })
      })

      test('the design reference draws every status badge and bar pattern', async ({
        page,
      }, testInfo) => {
        await page.goto('/design')
        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)

        const badges = await page.locator('[data-status]').evaluateAll((nodes) =>
          nodes.map((node) => ({
            text: (node.textContent ?? '').trim(),
            icon: node.querySelector('svg')?.getAttribute('class') ?? '',
            color: getComputedStyle(node).color,
          })),
        )
        expect(badges).toHaveLength(8)
        for (const badge of badges) {
          expect(badge.text.length).toBeGreaterThan(0)
          expect(badge.icon).toContain('lucide')
        }
        expect(new Set(badges.map((badge) => badge.icon)).size).toBe(8)
        expect(new Set(badges.map((badge) => badge.text)).size).toBe(8)

        const bars = await page.locator('[role="img"][data-bar]').evaluateAll((nodes) =>
          nodes.map((node) => {
            const style = getComputedStyle(node)
            return {
              name: node.getAttribute('aria-label'),
              image: style.backgroundImage,
              borderStyle: style.borderTopStyle,
              radius: style.borderTopLeftRadius,
            }
          }),
        )
        expect(bars).toHaveLength(5)
        expect(new Set(bars.map((bar) => `${bar.image}|${bar.borderStyle}`)).size).toBe(5)
        for (const bar of bars) {
          expect(bar.name).toBeTruthy()
          expect(bar.radius).toBe('3px')
        }
        expect(bars.filter((bar) => bar.image.includes('repeating-linear-gradient'))).toHaveLength(
          2,
        )
        expect(bars.filter((bar) => bar.borderStyle === 'dashed')).toHaveLength(1)
        expect(bars.filter((bar) => bar.borderStyle === 'dotted')).toHaveLength(1)

        await expect(
          page.getByRole('list', { name: 'Bar fill legend' }).getByRole('listitem'),
        ).toHaveCount(5)
        const radius = await page
          .getByLabel('Application')
          .evaluate((node) => getComputedStyle(node).borderTopLeftRadius)
        expect(radius).toBe('6px')

        await testInfo.attach(`design-${themeName}-${size.name}`, {
          body: await page.screenshot({ fullPage: true }),
          contentType: 'image/png',
        })
      })

      if (size.width === 390) {
        test('no screen scrolls sideways', async ({ page }) => {
          for (const path of screens) {
            await page.goto(path)
            await expect(page.getByRole('banner')).toBeVisible()
            await page.waitForLoadState('networkidle')
            expect(
              await horizontalOverflow(page),
              `${path} at ${size.width} px`,
            ).toBeLessThanOrEqual(0)
          }
        })
      }
    })
  }
}

test('a tab opens its screen without a page load', async ({ page }) => {
  await page.goto('/')
  await page.evaluate(() => {
    ;(window as unknown as { marker: string }).marker = 'kept'
  })
  await page.getByRole('link', { name: 'Queues' }).click()
  await expect(page.getByRole('heading', { name: 'Queues' })).toBeVisible()
  await expect(page.getByText('No DBOS connection is active')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Queues' })).toHaveAttribute('aria-current', 'page')
  expect(await page.evaluate(() => (window as unknown as { marker: string }).marker)).toBe('kept')
})

async function openDesign(page: Page) {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible()
  await page.evaluate(() => {
    history.pushState(null, '', '/design')
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
  })
  await expect(page.getByRole('heading', { name: 'Design reference' })).toBeVisible()
  await expect(page.locator('[data-design-row]')).toHaveCount(600, { timeout: 30_000 })
}

test('a tab counts mounted rows down in chunks, then navigates', async ({ page }) => {
  await openDesign(page)
  await page.evaluate(() => {
    const samples: { rows: number; path: string }[] = []
    ;(window as unknown as { samples: typeof samples }).samples = samples
    new MutationObserver(() => {
      samples.push({
        rows: document.querySelectorAll('[data-design-row]').length,
        path: location.pathname,
      })
    }).observe(document.body, { childList: true, subtree: true })
  })
  await page.getByRole('link', { name: 'Queues' }).click()
  await expect(page).toHaveURL(/\/queues$/)
  await expect(page.getByRole('heading', { name: 'Queues' })).toBeVisible()
  const samples = await page.evaluate(
    () => (window as unknown as { samples: { rows: number; path: string }[] }).samples,
  )
  const draining = samples.filter((sample) => sample.path === '/design')
  expect(draining.some((sample) => sample.rows > 0 && sample.rows < 600)).toBe(true)
  expect(draining.at(-1)?.rows).toBe(0)
  await expect(page.locator('[data-leaving]')).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: 'Sections' })).toHaveAttribute(
    'aria-busy',
    'false',
  )
})

test('a modified click on a tab is left to the browser', async ({ page, context }) => {
  await openDesign(page)
  const opened = context.waitForEvent('page')
  await page.getByRole('link', { name: 'Queues' }).click({ modifiers: ['ControlOrMeta'] })
  await (await opened).close()
  await page.waitForTimeout(500)
  await expect(page).toHaveURL(/\/design$/)
  await expect(page.locator('[data-design-row]')).toHaveCount(600)
})

test('going back while the rows drain is not overridden by the tab', async ({ page }) => {
  await openDesign(page)
  await page.evaluate(() => {
    ;(
      [...document.querySelectorAll('nav a')].find(
        (link) => link.textContent === 'Queues',
      ) as HTMLAnchorElement
    ).click()
    history.back()
  })
  await expect(page).toHaveURL(/\/$/)
  await page.waitForTimeout(1_000)
  await expect(page).toHaveURL(/\/$/)
  await expect(page.locator('[data-leave-failed]')).toHaveCount(0)
})

test('two quick clicks on different tabs make one history entry', async ({ page }) => {
  await openDesign(page)
  const before = await page.evaluate(() => history.length)
  await page.evaluate(() => {
    for (const name of ['Queues', 'Schedules']) {
      ;(
        [...document.querySelectorAll('nav a')].find(
          (link) => link.textContent === name,
        ) as HTMLAnchorElement
      ).click()
    }
  })
  await expect(page).toHaveURL(/\/schedules$/)
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => history.length)).toBe(before + 1)
})

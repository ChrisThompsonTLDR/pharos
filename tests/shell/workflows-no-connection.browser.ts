import { expect, test } from '@playwright/test'

const widths = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
] as const

for (const size of widths) {
  test.describe(`${size.width} px`, () => {
    test.use({ viewport: { width: size.width, height: size.height } })

    test('/workflows with no active connection names the missing connection and links to Manage connections', async ({
      page,
    }) => {
      const consoleErrors: string[] = []
      page.on('console', (message) => {
        if (message.type() === 'error') {
          consoleErrors.push(message.text())
        }
      })
      page.on('pageerror', (error) => consoleErrors.push(error.message))

      await page.goto('/workflows')
      await expect(page.getByText('No DBOS connection is active')).toBeVisible()
      await expect(page.getByRole('link', { name: 'Manage connections' }).last()).toBeVisible()
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        ),
      ).toBeLessThanOrEqual(0)
      expect(consoleErrors).toEqual([])
    })
  })
}

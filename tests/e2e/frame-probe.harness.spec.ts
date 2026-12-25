import { expect, type Page, test } from '@playwright/test'
import { sleep } from '../harness/docker.ts'
import { expectPhasesWithinBudget, installProbeNow } from './frame-probe.ts'

const budgetMs = 250

const work = (page: Page, ms: number, tasks = 1) =>
  page.evaluate(
    async ([duration, count]) => {
      for (let done = 0; done < count; done += 1) {
        await new Promise<void>((resolve) => {
          setTimeout(() => {
            const end = performance.now() + duration
            while (performance.now() < end);
            resolve()
          }, 0)
        })
      }
    },
    [ms, tasks] as const,
  )

// The renderer process of the page is the one whose processor time grows while the page works.
async function rendererPid(page: Page): Promise<number> {
  const browser = page.context().browser()
  if (browser === null) throw new Error('the page has no browser')
  const session = await browser.newBrowserCDPSession()
  const cpuTimes = async () => {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo')
    return new Map(processInfo.map((info) => [info.id, info.cpuTime]))
  }
  const before = await cpuTimes()
  await work(page, 500)
  const after = await cpuTimes()
  await session.detach()
  const grown = [...after].map(([id, time]) => ({ id, by: time - (before.get(id) ?? 0) }))
  const busiest = grown.sort((a, b) => b.by - a.by)[0]
  if (busiest === undefined) throw new Error('the browser names no process')
  return busiest.id
}

test('the frame probe fails a page whose own work passes the budget', async ({ page }) => {
  await installProbeNow(page, { phase: 'working', rowSelector: null })
  await work(page, 2_000)
  await expect(expectPhasesWithinBudget(page, budgetMs)).rejects.toThrow(
    /the processor time of a \d+ ms task while "working"/,
  )
})

test('the frame probe passes a page that only waited for a processor', async ({ page }) => {
  const pid = await rendererPid(page)
  await installProbeNow(page, { phase: 'stalled', rowSelector: null })
  const working = work(page, 150, 20)
  await sleep(500)
  process.kill(pid, 'SIGSTOP')
  try {
    await sleep(1_000)
  } finally {
    process.kill(pid, 'SIGCONT')
  }
  await working
  const longest = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        setTimeout(() => {
          const { tasks } = (window as unknown as { __probe: { tasks: { duration: number }[] } })
            .__probe
          resolve(Math.max(0, ...tasks.map((task) => task.duration)))
        }, 100)
      }),
  )
  expect(longest).toBeGreaterThan(budgetMs)
  await expectPhasesWithinBudget(page, budgetMs)
})

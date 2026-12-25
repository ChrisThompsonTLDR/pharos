import { expect, type Page, test } from '@playwright/test'
import { cpuMsOfLongTasks, type LongTask, type TraceEvent, traceCategories } from './frame-cpu.ts'

// The runner is shared with other jobs and a stall in style and layout can reach 2 s with no script
// running. A test that holds the budget gets three attempts and passes when one of them
// is clean; a regression that costs more than the budget on every attempt still fails.
export const loadedRunnerRetries = 2

type PhaseEnd = { url: string; rows: number | null }

type Probe = {
  phase: string
  unsupported: boolean
  rowSelector: string | null
  mark: string
  tasks: LongTask[]
  frames: Record<string, { duration: number; detail: string }>
  ends: Record<string, PhaseEnd>
  enter: (next: string) => void
}

type ProbeWindow = { __probe: Probe }

export type ProbeOptions = { phase: string; rowSelector: string | null }

export function probeInPage(options: ProbeOptions) {
  const probe: Probe = {
    phase: options.phase,
    unsupported: !PerformanceObserver.supportedEntryTypes.includes('long-animation-frame'),
    rowSelector: options.rowSelector,
    mark: `frame-probe-${performance.timeOrigin}-${Math.random()}`,
    tasks: [],
    frames: {},
    ends: {},
    enter(next) {
      probe.ends[probe.phase] = {
        url: location.href,
        rows:
          probe.rowSelector === null ? null : document.querySelectorAll(probe.rowSelector).length,
      }
      probe.phase = next
    },
  }
  ;(window as unknown as ProbeWindow).__probe = probe
  performance.mark(probe.mark)
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      probe.tasks.push({
        phase: probe.phase,
        startTime: entry.startTime,
        duration: entry.duration,
      })
    }
  }).observe({ type: 'longtask', buffered: false })
  if (probe.unsupported) return
  const path = (url: string) => {
    try {
      const parsed = new URL(url)
      return parsed.pathname + parsed.search
    } catch {
      return url
    }
  }
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const frame = entry as PerformanceEntry & {
        renderStart: number
        styleAndLayoutStart: number
        scripts: {
          sourceURL: string
          sourceFunctionName: string
          invoker: string
          invokerType: string
          duration: number
          forcedStyleAndLayoutDuration: number
        }[]
      }
      if (frame.duration < (probe.frames[probe.phase]?.duration ?? 0)) continue
      const scripts = frame.scripts
        .map(
          (script) =>
            `${script.invokerType} ${script.invoker} ${path(script.sourceURL)}#${script.sourceFunctionName} ${Math.round(script.duration)} ms (forced style and layout ${Math.round(script.forcedStyleAndLayoutDuration)} ms)`,
        )
        .join('; ')
      probe.frames[probe.phase] = {
        duration: frame.duration,
        detail: `frame ${Math.round(frame.duration)} ms, render started at +${Math.round(frame.renderStart - frame.startTime)} ms, style and layout at +${Math.round(frame.styleAndLayoutStart - frame.startTime)} ms, scripts: ${scripts === '' ? 'none' : scripts}`,
      }
    }
  }).observe({ type: 'long-animation-frame', buffered: false })
}

function browserOf(page: Page) {
  const browser = page.context().browser()
  if (browser === null) throw new Error('the page has no browser to trace')
  return browser
}

const startTrace = (page: Page) =>
  browserOf(page).startTracing(page, { categories: traceCategories })

export async function installProbeNow(page: Page, options: ProbeOptions) {
  await startTrace(page)
  await page.evaluate(probeInPage, options)
}

export async function installProbeOnLoad(page: Page, options: ProbeOptions) {
  await startTrace(page)
  await page.addInitScript(probeInPage, options)
}

export const enterPhase = (page: Page, name: string) =>
  page.evaluate((next) => (window as unknown as ProbeWindow).__probe.enter(next), name)

// Fails when one task of the page's main thread used more processor time than the budget.
export async function expectPhasesWithinBudget(page: Page, budgetMs: number) {
  const probe = await page.evaluate(() => {
    const live = (window as unknown as ProbeWindow).__probe
    live.enter(live.phase)
    return {
      unsupported: live.unsupported,
      mark: live.mark,
      tasks: live.tasks,
      frames: live.frames,
      ends: live.ends,
    }
  })
  const trace = JSON.parse((await browserOf(page).stopTracing()).toString()) as {
    traceEvents: TraceEvent[]
  }
  if (probe.unsupported) {
    throw new Error('this browser does not support long-animation-frame entries')
  }
  const describeTask = (name: string) => {
    const end = probe.ends[name]
    const ended =
      end === undefined
        ? ''
        : `; at its end: ${end.url}${end.rows === null ? '' : `, ${end.rows} rows mounted`}`
    return `its worst animation frame: ${probe.frames[name]?.detail ?? 'none recorded'}${ended}`
  }
  const long = probe.tasks.filter((task) => task.duration >= budgetMs)
  const cpuMs = cpuMsOfLongTasks(trace.traceEvents, probe.mark, long)
  await test.info().attach('long-task-phases', {
    contentType: 'application/json',
    body: JSON.stringify(
      [...new Set(probe.tasks.map((task) => task.phase))].map((name) => ({
        attempt: test.info().retry + 1,
        phase: name,
        longestTaskMs: Math.max(
          ...probe.tasks.filter((task) => task.phase === name).map((task) => task.duration),
        ),
        overBudget: long.flatMap((task, i) =>
          task.phase === name ? [{ ms: task.duration, cpuMs: cpuMs[i] }] : [],
        ),
        frame: probe.frames[name]?.detail ?? null,
        end: probe.ends[name] ?? null,
      })),
      null,
      2,
    ),
  })
  for (const [i, task] of long.entries()) {
    expect(
      cpuMs[i],
      `the processor time of a ${Math.round(task.duration)} ms task while "${task.phase}"; ${describeTask(task.phase)}`,
    ).toBeLessThan(budgetMs)
  }
}

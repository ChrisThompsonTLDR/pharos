import { expect, type Page, test } from '@playwright/test'

// The runner is shared with other jobs and a stall in style and layout can reach 2 s with no script
// running. A test that holds the budget gets three attempts and passes when one of them
// is clean; a regression that costs more than the budget on every attempt still fails.
export const loadedRunnerRetries = 2

type PhaseEnd = { url: string; rows: number | null }

type Probe = {
  phase: string
  unsupported: boolean
  rowSelector: string | null
  worst: Record<string, number>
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
    worst: {},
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
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      probe.worst[probe.phase] = Math.max(probe.worst[probe.phase] ?? 0, entry.duration)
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

export const installProbeNow = (page: Page, options: ProbeOptions) =>
  page.evaluate(probeInPage, options)

export const installProbeOnLoad = (page: Page, options: ProbeOptions) =>
  page.addInitScript(probeInPage, options)

export const enterPhase = (page: Page, name: string) =>
  page.evaluate((next) => (window as unknown as ProbeWindow).__probe.enter(next), name)

export async function expectPhasesWithinBudget(page: Page, budgetMs: number) {
  const probe = await page.evaluate(() => {
    const live = (window as unknown as ProbeWindow).__probe
    live.enter(live.phase)
    return {
      unsupported: live.unsupported,
      worst: live.worst,
      frames: live.frames,
      ends: live.ends,
    }
  })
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
  await test.info().attach('long-task-phases', {
    contentType: 'application/json',
    body: JSON.stringify(
      Object.entries(probe.worst).map(([name, duration]) => ({
        attempt: test.info().retry + 1,
        phase: name,
        longestTaskMs: duration,
        frame: probe.frames[name]?.detail ?? null,
        end: probe.ends[name] ?? null,
      })),
      null,
      2,
    ),
  })
  for (const [name, duration] of Object.entries(probe.worst)) {
    expect(duration, `the longest task while "${name}"; ${describeTask(name)}`).toBeLessThan(
      budgetMs,
    )
  }
}

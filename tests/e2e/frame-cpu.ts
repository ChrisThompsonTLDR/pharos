export type LongTask = { phase: string; startTime: number; duration: number }

export type TraceEvent = {
  name: string
  ph: string
  pid: number
  tid: number
  ts: number
  dur?: number
  tdur?: number
  args?: { data?: { startTime?: number } }
}

export const traceCategories = ['blink.user_timing', 'disabled-by-default-devtools.timeline']

// The processor time each long task used, from the trace of the page's main thread. A long task lasts by the
// clock, so on a loaded runner it also counts the time in which the thread waited for a processor; the trace's
// thread duration does not. `mark` is a performance.mark of the same document: it ties the two clocks together.
export function cpuMsOfLongTasks(events: TraceEvent[], mark: string, tasks: LongTask[]): number[] {
  const anchor = events.find((event) => event.name === mark)
  const anchoredAt = anchor?.args?.data?.startTime
  if (anchor === undefined || anchoredAt === undefined) {
    throw new Error(`the browser trace does not hold the mark ${mark}`)
  }
  const origin = anchor.ts / 1000 - anchoredAt
  const ran = events.filter(
    (event) =>
      event.name === 'RunTask' &&
      event.ph === 'X' &&
      event.pid === anchor.pid &&
      event.tid === anchor.tid,
  )
  return tasks.map((task) => {
    let best: { event: TraceEvent; overlap: number } | undefined
    for (const event of ran) {
      const start = event.ts / 1000 - origin
      const end = start + (event.dur ?? 0) / 1000
      const overlap =
        Math.min(end, task.startTime + task.duration) - Math.max(start, task.startTime)
      if (best === undefined || overlap > best.overlap) best = { event, overlap }
    }
    if (best === undefined || best.overlap < task.duration / 2 || best.event.tdur === undefined) {
      throw new Error(
        `the browser trace does not hold the ${Math.round(task.duration)} ms task of "${task.phase}" with its processor time`,
      )
    }
    return best.event.tdur / 1000
  })
}

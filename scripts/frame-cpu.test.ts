import { describe, expect, it } from 'vitest'
import { cpuMsOfLongTasks, type TraceEvent } from '../tests/e2e/frame-cpu'

const page = { pid: 7, tid: 70 }
const mark: TraceEvent = {
  name: 'the-mark',
  ph: 'I',
  ...page,
  ts: 5_100_000,
  args: { data: { startTime: 100 } },
}
const ran = (startMs: number, ms: number, cpuMs: number, thread = page): TraceEvent => ({
  name: 'RunTask',
  ph: 'X',
  ...thread,
  ts: 5_000_000 + startMs * 1000,
  dur: ms * 1000,
  tdur: cpuMs * 1000,
})
const long = { phase: 'loading', startTime: 200, duration: 300 }

describe('the processor time of a long task', () => {
  it('is the thread time of the task that the browser timed, on the clock of the page', () => {
    const events = [mark, ran(100, 90, 90), ran(199, 302, 120), ran(520, 300, 290)]
    expect(cpuMsOfLongTasks(events, 'the-mark', [long])).toEqual([120])
  })

  it('does not take the task of another thread or process', () => {
    const events = [
      mark,
      ran(199, 302, 5, { pid: 7, tid: 71 }),
      ran(199, 302, 6, { pid: 8, tid: 70 }),
      ran(201, 298, 280),
    ]
    expect(cpuMsOfLongTasks(events, 'the-mark', [long])).toEqual([280])
  })

  it('fails when the trace does not hold the task, its thread time or the mark', () => {
    expect(() => cpuMsOfLongTasks([mark, ran(900, 300, 1)], 'the-mark', [long])).toThrow(
      'does not hold the 300 ms task of "loading"',
    )
    const untimed = { ...ran(200, 300, 1), tdur: undefined }
    expect(() => cpuMsOfLongTasks([mark, untimed], 'the-mark', [long])).toThrow(
      'does not hold the 300 ms task of "loading"',
    )
    expect(() => cpuMsOfLongTasks([ran(200, 300, 1)], 'the-mark', [long])).toThrow('the mark')
  })
})

import { writeFileSync } from 'node:fs'

export type TimelineEntry = { phase: string; seconds: number }

export type TimelineFile = { entries: TimelineEntry[]; current: string | null; finished: boolean }

export class Timeline {
  readonly entries: TimelineEntry[] = []
  current: string | null = null
  finished = false
  readonly #file: string
  #phaseStarted = 0

  constructor(file: string) {
    this.#file = file
    this.#save()
  }

  begin(phase: string): void {
    this.current = phase
    this.#phaseStarted = Date.now()
    this.#save()
  }

  end(): void {
    if (this.current === null) {
      throw new Error('no phase is running')
    }
    this.record(this.current, (Date.now() - this.#phaseStarted) / 1000)
    this.current = null
    this.#save()
  }

  record(phase: string, seconds: number): void {
    this.entries.push({ phase, seconds })
    this.#save()
  }

  finish(): void {
    this.finished = true
    this.#save()
  }

  #save(): void {
    const body: TimelineFile = {
      entries: this.entries,
      current: this.current,
      finished: this.finished,
    }
    writeFileSync(this.#file, `${JSON.stringify(body)}\n`)
  }
}

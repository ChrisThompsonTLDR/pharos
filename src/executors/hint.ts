import type { ExecutorsView } from '../server/dbos/read'

export type HintTarget = { applicationName: string | null; applicationVersion: string | null }

type Unseen = { applicationName: string | null; version: string; windowMs: number }

export type ExecutorHint =
  | { kind: 'seen' }
  | ({ kind: 'none_seen' } & Unseen)
  | ({ kind: 'unverified' } & Unseen)
  | { kind: 'no_version' }

const hourMs = 3_600_000
const minuteMs = 60_000

export function windowWords(windowMs: number): string {
  if (windowMs % hourMs === 0) {
    const hours = windowMs / hourMs
    return hours === 1 ? 'last hour' : `last ${hours} hours`
  }
  const minutes = Math.round(windowMs / minuteMs)
  return minutes === 1 ? 'last minute' : `last ${minutes} minutes`
}

export function executorHintFor(view: ExecutorsView, target: HintTarget): ExecutorHint {
  const { applicationName, applicationVersion } = target
  if (applicationVersion === null) {
    return { kind: 'no_version' }
  }
  const seen = view.executors.some(
    (executor) =>
      executor.applicationVersion === applicationVersion &&
      executor.applicationName === applicationName,
  )
  if (seen) {
    return { kind: 'seen' }
  }
  return {
    kind: view.truncated ? 'unverified' : 'none_seen',
    applicationName,
    version: applicationVersion,
    windowMs: view.windowMs,
  }
}

function subject(hint: Unseen): string {
  return hint.applicationName === null
    ? `application version ${hint.version}`
    : `application ${hint.applicationName} version ${hint.version}`
}

export function hintMessage(hint: ExecutorHint): string | null {
  switch (hint.kind) {
    case 'none_seen':
      return `No executor running ${subject(hint)} has been seen in the ${windowWords(hint.windowMs)} (inferred from recent executor ids), so this workflow may wait until one starts.`
    case 'unverified':
      return `No executor running ${subject(hint)} was found among the newest workflows of the ${windowWords(hint.windowMs)}. That scan stopped at its row limit, so one may still be running.`
    case 'seen':
    case 'no_version':
      return null
  }
}

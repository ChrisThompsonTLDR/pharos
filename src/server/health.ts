import { version as packageVersion } from '../../package.json'

export type HealthResponse = {
  status: 200 | 503
  body: { status: 'ok' | 'starting'; version: string }
}

export type Health = {
  markReady(): void
  check(): HealthResponse
}

export function createHealth(version: string = packageVersion): Health {
  let ready = false
  return {
    markReady() {
      ready = true
    },
    check() {
      return ready
        ? { status: 200, body: { status: 'ok', version } }
        : { status: 503, body: { status: 'starting', version } }
    },
  }
}

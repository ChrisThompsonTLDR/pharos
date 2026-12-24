import { readSchemaVersion } from './check'
import { describeFailure, UnsupportedSchemaVersionError } from './errors'
import { type ReadOnlySession, type SessionOptions, withReadOnlySession } from './session'
import { schemaVersionSupported, unsupportedSchemaVersionMessage } from './window'

export { closeReadPools, closeReadPoolsFor } from './session'
export type { ReadOnlySession }

export type GateResult =
  | { state: 'ok'; schemaVersion: number }
  | { state: 'unsupported'; schemaVersion: number; message: string }
  | { state: 'unreachable'; message: string }

export async function withGatedReadSession<T>(
  url: string,
  work: (session: ReadOnlySession, schemaVersion: number) => Promise<T>,
  options: SessionOptions = {},
): Promise<T> {
  return withReadOnlySession(
    url,
    async (session) => {
      const schemaVersion = await readSchemaVersion(session)
      if (!schemaVersionSupported(schemaVersion)) {
        throw new UnsupportedSchemaVersionError(
          schemaVersion,
          unsupportedSchemaVersionMessage(schemaVersion),
        )
      }
      return work(session, schemaVersion)
    },
    options,
  )
}

export async function gateConnection(
  url: string,
  options: SessionOptions = {},
): Promise<GateResult> {
  try {
    const schemaVersion = await withGatedReadSession(
      url,
      async (_session, version) => version,
      options,
    )
    return { state: 'ok', schemaVersion }
  } catch (error) {
    if (error instanceof UnsupportedSchemaVersionError) {
      return { state: 'unsupported', schemaVersion: error.version, message: error.message }
    }
    return { state: 'unreachable', message: describeFailure(error) }
  }
}

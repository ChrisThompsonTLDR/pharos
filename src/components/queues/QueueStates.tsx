import { Database, Hourglass, Layers, RefreshCw, ServerCrash, TriangleAlert } from 'lucide-react'
import type { QueueListError } from '../../queues/client'
import { tapLink } from '../responsive/touch'

const action =
  'inline-flex items-center gap-[6px] rounded-ui border border-line bg-surface px-[10px] py-[4px] text-ink hover:bg-surface-2'

const failureTitles: Record<QueueListError['kind'], string> = {
  query_timeout: 'The query took too long',
  pool_busy: 'The database connections are busy',
  database_unreachable: 'The DBOS database could not be read',
  unsupported_schema_version: 'This database is outside the supported schema versions',
  no_active_connection: 'No DBOS connection is active',
  connection_unusable: 'The stored connection cannot be used',
  network: 'The app server could not be reached',
  unexpected: 'The queues could not be loaded',
}

export function QueuesLoading() {
  return (
    <p
      role="status"
      aria-live="polite"
      data-state="loading"
      className="flex items-center gap-2 text-muted"
    >
      <RefreshCw aria-hidden="true" size={14} className="spin" /> Loading queues
    </p>
  )
}

export function QueuesError({ error, onRetry }: { error: QueueListError; onRetry: () => void }) {
  const Icon = error.kind === 'query_timeout' ? Hourglass : ServerCrash
  return (
    <div
      role="alert"
      data-state="error"
      data-error-kind={error.kind}
      className="rounded-ui border border-danger bg-surface p-4"
    >
      <p className="flex items-center gap-2 font-semibold text-danger">
        <Icon aria-hidden="true" size={18} /> {failureTitles[error.kind]}
      </p>
      <p className="mt-2">{error.message}</p>
      <button type="button" className={`${action} mt-3`} onClick={onRetry}>
        <RefreshCw aria-hidden="true" size={14} /> Try again
      </button>
    </div>
  )
}

export function QueuesStale({
  error,
  updatedAt,
  onRetry,
}: {
  error: QueueListError
  updatedAt: number
  onRetry: () => void
}) {
  return (
    <div
      role="alert"
      data-state="stale"
      className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-ui border border-warn bg-surface px-3 py-2"
    >
      <TriangleAlert aria-hidden="true" size={16} className="text-warn" />
      <span className="font-semibold text-warn">Stale</span>
      <span>The refresh failed. {error.message}</span>
      <span>
        The table below is from {new Date(updatedAt).toLocaleTimeString()} and may be out of date.
      </span>
      <button type="button" className={`${action} ml-auto`} onClick={onRetry}>
        <RefreshCw aria-hidden="true" size={14} /> Try again
      </button>
    </div>
  )
}

export function QueuesEmpty() {
  return (
    <div data-state="empty" className="rounded-ui border border-line bg-surface p-6 text-center">
      <Layers aria-hidden="true" size={28} className="mx-auto text-muted" />
      <p className="mt-2 font-semibold">No queues</p>
      <p className="mt-1 text-muted">
        This database has no registered queue and no workflow waiting on one. An application
        registers a queue when it starts, or an admin can register one here.
      </p>
    </div>
  )
}

export function QueuesNoConnection({ canManage }: { canManage: boolean }) {
  return (
    <div
      data-state="no-connection"
      className="rounded-ui border border-line bg-surface p-6 text-center"
    >
      <Database aria-hidden="true" size={28} className="mx-auto text-muted" />
      <p className="mt-2 font-semibold">No DBOS connection is active</p>
      <p className="mt-1 text-muted">
        {canManage ? (
          <>
            Add a connection, or choose one in the header, to see its queues.{' '}
            <a href="/connections" className={`text-accent underline ${tapLink}`}>
              Manage connections
            </a>
          </>
        ) : (
          'Ask an admin to add a DBOS connection, then choose it in the header.'
        )}
      </p>
    </div>
  )
}

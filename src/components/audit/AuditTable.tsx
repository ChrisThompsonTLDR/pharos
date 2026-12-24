import { Ban, CircleCheck, CircleX, Hourglass, type LucideIcon, SkipForward } from 'lucide-react'
import type { AuditLogEntry } from '../../audit/client'
import { useReleaseOnLeave } from '../../workflows/releaseOnLeave'
import { ScrollBox } from '../overview/ScrollBox'
import { Untrusted } from '../Untrusted'

const outcomes: Record<AuditLogEntry['outcome'], { label: string; icon: LucideIcon }> = {
  attempted: { label: 'Attempted', icon: Hourglass },
  succeeded: { label: 'Succeeded', icon: CircleCheck },
  failed: { label: 'Failed', icon: CircleX },
  refused: { label: 'Refused', icon: Ban },
  skipped: { label: 'Skipped', icon: SkipForward },
}

export function OutcomeBadge({ outcome }: { outcome: AuditLogEntry['outcome'] }) {
  const { label, icon: Icon } = outcomes[outcome]
  return (
    <span data-outcome={outcome} className="inline-flex items-center gap-1 whitespace-nowrap">
      <Icon aria-hidden="true" size={14} /> {label}
    </span>
  )
}

export function formatAuditTime(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`
}

const shownTargets = 3

type Parameters = AuditLogEntry['parameters']

const describers: Record<string, (parameters: Parameters) => string> = {
  user_create: (p) => `Created user ${p.username} as ${p.role}`,
  user_role: (p) => `Changed ${p.username} from ${p.from} to ${p.to}`,
  user_disable: (p) => `Disabled user ${p.username}`,
  user_enable: (p) => `Enabled user ${p.username}`,
  user_delete: (p) => `Deleted user ${p.username}`,
  user_password_change: (p) => `${p.username} changed their own password`,
  user_password_reset: (p) => `Reset the password of ${p.username}`,
  connection_create: () => 'Created the connection',
  connection_update: (p) =>
    `Changed ${p.changed}${typeof p.previousName === 'string' && p.previousName !== '' ? ` (was ${p.previousName})` : ''}`,
  connection_delete: () => 'Deleted the connection',
}

export function describeChange(entry: AuditLogEntry): string | null {
  return describers[entry.action]?.(entry.parameters) ?? null
}

function Targets({ entry }: { entry: AuditLogEntry }) {
  if (entry.targetCount === 0) {
    return <span className="text-muted">None</span>
  }
  const shown = entry.targetIds.slice(0, shownTargets)
  const more = entry.targetCount - shown.length
  return (
    <span data-targets={entry.targetCount}>
      <span className="font-mono">
        <Untrusted text={shown.join(', ')} />
      </span>
      {more > 0 && (
        <span className="text-muted">{` and ${more} more (${entry.targetCount} in all)`}</span>
      )}
    </span>
  )
}

export function AuditTable({
  entries,
  onShowDetails,
}: {
  entries: readonly AuditLogEntry[]
  onShowDetails: (parentId: string) => void
}) {
  const mounted = useReleaseOnLeave(entries.length)
  return (
    <div className="overflow-hidden rounded-ui border border-line bg-surface">
      <ScrollBox label="Audit log">
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-line text-[12px] text-muted">
              {['Time', 'Actor', 'Action', 'Targets', 'Connection', 'Outcome', 'Entry'].map(
                (name) => (
                  <th key={name} scope="col" className="px-3 py-2 font-semibold">
                    {name}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {entries.slice(0, mounted).map((entry) => (
              <tr
                key={entry.id}
                data-entry-id={entry.id}
                className="border-b border-line align-top"
              >
                <td className="whitespace-nowrap px-3 py-2">
                  <time dateTime={entry.occurredAt}>{formatAuditTime(entry.occurredAt)}</time>
                </td>
                <td className="px-3 py-2">
                  <span data-actor>
                    <Untrusted text={entry.actor} />
                  </span>
                  <span className="block text-[12px] text-muted">
                    {entry.actorId !== null
                      ? `${entry.actorRole}, user ${entry.actorId}`
                      : entry.actor === 'anonymous'
                        ? `${entry.actorRole}, no sign-in, no user id`
                        : `${entry.actorRole}, written before user ids were recorded`}
                  </span>
                </td>
                <td className="px-3 py-2">
                  <span className="font-mono">{entry.action}</span>
                  {describeChange(entry) !== null && (
                    <span data-change className="block text-[12px] text-muted">
                      {describeChange(entry)}
                    </span>
                  )}
                </td>
                <td className="px-3 py-2">
                  <Targets entry={entry} />
                </td>
                <td className="px-3 py-2">
                  {entry.connectionName === null ? (
                    <span className="text-muted">None</span>
                  ) : (
                    <Untrusted text={entry.connectionName} />
                  )}
                </td>
                <td className="px-3 py-2">
                  <OutcomeBadge outcome={entry.outcome} />
                  {entry.message !== null && (
                    <span className="block text-[12px] text-muted">
                      <Untrusted text={entry.message} />
                    </span>
                  )}
                </td>
                <td className="px-3 py-2">
                  <span className="font-mono">{`#${entry.id}`}</span>
                  {entry.detailCount > 0 && (
                    <button
                      type="button"
                      className="block text-accent underline"
                      onClick={() => onShowDetails(entry.id)}
                    >
                      {`Show its ${entry.detailCount} detail ${entry.detailCount === 1 ? 'entry' : 'entries'}`}
                    </button>
                  )}
                  {entry.parentId !== null && (
                    <button
                      type="button"
                      className="block text-accent underline"
                      onClick={() => onShowDetails(entry.parentId as string)}
                    >
                      {`Part of summary #${entry.parentId}`}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollBox>
    </div>
  )
}

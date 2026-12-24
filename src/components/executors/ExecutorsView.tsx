import { Info, Server } from 'lucide-react'
import { windowWords } from '../../executors/hint'
import type { ExecutorSummary } from '../../server/dbos/read'
import { formatAge } from '../../workflows/format'
import { ScrollBox } from '../overview/ScrollBox'
import { Untrusted } from '../Untrusted'

export function ExecutorsNotice({ windowMs }: { windowMs: number }) {
  const window = windowWords(windowMs)
  return (
    <div
      data-executors-notice
      className="mb-3 flex items-start gap-2 rounded-ui border border-line bg-surface px-3 py-2"
    >
      <Info aria-hidden="true" size={16} className="mt-[2px] shrink-0 text-muted" />
      <div className="grid gap-1">
        <p>
          This list is inferred from recent executor ids on workflows that were created or started
          in the {window}. It is not a live registry: DBOS has no executors table, so an executor
          that is running but has not picked up or finished a recent workflow does not appear, and
          one that stopped stays listed until its last workflow is older than that.
        </p>
        <p className="text-muted">
          An application started without DBOS__VMID reports the executor id "local", so one id can
          be several processes. Only workflows an executor wrote itself count (running, succeeded,
          failed or out of retries); a workflow that was canceled, resumed or queued again is left
          out, because those changes do not come from the executor.
        </p>
      </div>
    </div>
  )
}

export function ExecutorsEmpty({ windowMs }: { windowMs: number }) {
  return (
    <div data-state="empty" className="rounded-ui border border-line bg-surface p-6 text-center">
      <Server aria-hidden="true" size={28} className="mx-auto text-muted" />
      <p className="mt-2 font-semibold">{`No executor ids seen in the ${windowWords(windowMs)}`}</p>
      <p className="mt-1 text-muted">
        {`No workflow created or started in the ${windowWords(windowMs)} carries an executor id that an executor wrote. Nothing is running, or the applications have been quiet.`}
      </p>
    </div>
  )
}

export function ExecutorsTable({
  executors,
  asOfMs,
  windowMs,
}: {
  executors: readonly ExecutorSummary[]
  asOfMs: number
  windowMs: number
}) {
  return (
    <div className="overflow-hidden rounded-ui border border-line bg-surface">
      <ScrollBox label="Executors">
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-line text-[12px] text-muted">
              <th scope="col" className="px-3 py-2 font-semibold">
                Executor
              </th>
              <th scope="col" className="px-3 py-2 font-semibold">
                Application
              </th>
              <th scope="col" className="px-3 py-2 font-semibold">
                Application version
              </th>
              <th scope="col" className="px-3 py-2 font-semibold">
                Last activity
              </th>
              <th scope="col" className="px-3 py-2 text-right font-semibold">
                {`Pending workflows (${windowWords(windowMs)})`}
              </th>
            </tr>
          </thead>
          <tbody>
            {executors.map((executor) => (
              <tr
                key={`${executor.executorId}\u0000${executor.applicationName ?? ''}\u0000${executor.applicationVersion ?? ''}`}
                data-executor-id={executor.executorId}
                data-active={executor.activeWorkflows}
                className="border-b border-line last:border-b-0"
              >
                <td className="whitespace-nowrap px-3 py-2 font-mono">
                  <Untrusted text={executor.executorId} />
                </td>
                <td className="px-3 py-2">
                  {executor.applicationName === null ? (
                    <span className="text-muted">No name recorded</span>
                  ) : (
                    <span className="font-mono">
                      <Untrusted text={executor.applicationName} />
                    </span>
                  )}
                </td>
                <td className="px-3 py-2">
                  {executor.applicationVersion === null ? (
                    <span className="text-muted">No version recorded</span>
                  ) : (
                    <span className="font-mono">{executor.applicationVersion}</span>
                  )}
                </td>
                <td className="whitespace-nowrap px-3 py-2">
                  {formatAge(asOfMs - executor.lastActivityMs)}
                </td>
                <td className="px-3 py-2 text-right font-mono">{executor.activeWorkflows}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollBox>
    </div>
  )
}

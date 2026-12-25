import {
  CircleAlert,
  CircleCheck,
  FileX,
  LoaderCircle,
  MousePointerClick,
  OctagonX,
  X,
} from 'lucide-react'
import { type ReactNode, type Ref, useEffect, useRef } from 'react'
import type { Role } from '../../server/auth/policy'
import type { WorkflowDetail } from '../../server/dbos/read'
import type { WorkflowListError } from '../../workflows/client'
import { clearDeletionNotice, useDeletionNotice } from '../../workflows/deletionNotice'
import { describeError } from '../../workflows/errorView'
import { formatAge, formatWorkflowDuration } from '../../workflows/format'
import { languageOf } from '../../workflows/language'
import { Untrusted } from '../Untrusted'
import { ActionBar } from './ActionBar'
import { CopyId } from './CopyId'
import { DetailTabs } from './DetailTabs'
import { EnqueuedHint, type ExecutorsLookup } from './EnqueuedHint'
import { ErrorText } from './ErrorText'
import { ListError, StaleBanner } from './ListStates'
import { StatusLabel } from './WorkflowCard'

function openedByKeyboard(): boolean {
  const active = document.activeElement
  return active === document.body || active?.matches('[data-workflow-id]:focus-visible') === true
}

const paneClass = 'min-w-0 rounded-ui border border-line bg-surface p-4'
const failedStatuses = new Set(['ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'])
const closeButton =
  'inline-flex items-center gap-[4px] rounded-ui border border-line px-[8px] py-[4px] text-muted hover:bg-surface-2'

type Props = {
  connectionId: string | null
  id: string | undefined
  workflow: WorkflowDetail | undefined
  error: WorkflowListError | null
  updatedAt: number
  asOfMs: number
  actorRole: Role
  schemaVersion: number
  csrfToken: string | null
  executors: ExecutorsLookup
  onClose: () => void
  onRetry: () => void
}

function MissingPane({ id, onClose: close }: { id: string; onClose: () => void }) {
  const notice = useDeletionNotice(id)
  const onClose = () => {
    clearDeletionNotice()
    close()
  }
  const pane = useRef<HTMLElement>(null)
  useEffect(() => {
    if (notice !== null) {
      pane.current?.focus()
    }
  }, [notice])
  return (
    <aside
      ref={pane}
      tabIndex={-1}
      aria-label="Workflow detail"
      data-pane="missing"
      className={paneClass}
    >
      <IdLine id={id} onClose={onClose} />
      {notice !== null && (
        <p
          role="status"
          data-action-done={notice.tone === 'done' ? '' : undefined}
          data-action-warning={notice.tone === 'warning' ? '' : undefined}
          className={`mt-3 flex items-start gap-[6px] font-semibold ${notice.tone === 'done' ? 'text-ok' : 'text-danger'}`}
        >
          {notice.tone === 'done' ? (
            <CircleCheck aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
          ) : (
            <CircleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
          )}
          <span className="min-w-0 break-words">{notice.message}</span>
        </p>
      )}
      <p className="mt-3 flex items-center gap-2 font-semibold">
        <FileX aria-hidden="true" size={18} /> This workflow no longer exists
      </p>
      <p className="mt-1 text-muted">
        It is not in the DBOS database any more; it was probably deleted after the list loaded.
      </p>
      <button type="button" onClick={onClose} className={`mt-3 ${closeButton}`}>
        Clear the selection
      </button>
    </aside>
  )
}

function IdLine({
  id,
  onClose,
  idRef,
}: {
  id: string
  onClose: () => void
  idRef?: Ref<HTMLParagraphElement>
}) {
  return (
    <div className="flex items-start gap-2">
      <p
        ref={idRef}
        tabIndex={-1}
        className="min-w-0 truncate font-mono text-[12px]"
        title={id}
        data-selected-id
      >
        <Untrusted text={id} />
      </p>
      <button
        type="button"
        aria-label="Close and clear the selection"
        onClick={onClose}
        className={`ml-auto ${closeButton}`}
      >
        <X aria-hidden="true" size={14} /> Close
      </button>
    </div>
  )
}

function Chip({
  name,
  label,
  value,
  mono,
}: {
  name: string
  label?: string
  value: ReactNode
  mono?: boolean
}) {
  return (
    <li
      data-chip={name}
      className="inline-flex max-w-full items-baseline gap-[6px] rounded-full border border-line px-[10px] py-[2px] text-[12px]"
    >
      {label !== undefined && <span className="text-muted">{label}</span>}
      <span className={`min-w-0 break-all ${mono === true ? 'font-mono' : ''}`}>{value}</span>
    </li>
  )
}

function FailureBlock({ workflow }: { workflow: WorkflowDetail }) {
  return (
    <section
      data-failure
      aria-label="Failure"
      className="mt-3 rounded-ui border border-danger p-3 text-[13px]"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="flex items-center gap-[6px] font-semibold text-danger">
          <OctagonX aria-hidden="true" size={16} /> Failed
        </p>
        <p data-attempts={workflow.recoveryAttempts} className="ml-auto font-semibold">
          {workflow.recoveryAttempts === 1 ? '1 attempt' : `${workflow.recoveryAttempts} attempts`}
        </p>
      </div>
      <div className="mt-2">
        <ErrorText view={describeError(workflow)} />
      </div>
    </section>
  )
}

function when(ms: number | null): string {
  return ms === null ? 'none' : new Date(ms).toISOString()
}

function orNone(value: string | null): ReactNode {
  return value === null ? 'none' : <Untrusted text={value} />
}

function Chips({ workflow, asOfMs }: { workflow: WorkflowDetail; asOfMs: number }) {
  const language = languageOf(workflow.serialization)
  return (
    <ul aria-label="Facts" className="mt-3 flex flex-wrap gap-2">
      <Chip name="queue" label="Queue" value={orNone(workflow.queue)} />
      <Chip name="application" label="Application" value={orNone(workflow.applicationName)} />
      <Chip name="version" label="Version" value={orNone(workflow.applicationVersion)} mono />
      <Chip name="executor" label="Executor" value={orNone(workflow.executorId)} mono />
      <Chip name="age" label="Age" value={formatAge(asOfMs - workflow.createdAt)} />
      <Chip
        name="duration"
        label="Duration"
        value={formatWorkflowDuration(workflow, asOfMs)}
        mono
      />
      {language.known ? (
        <Chip name="language" label="Language" value={language.name} />
      ) : (
        <Chip name="language" value="language unknown" />
      )}
    </ul>
  )
}

export function DetailPane({
  connectionId,
  id,
  workflow,
  error,
  updatedAt,
  asOfMs,
  actorRole,
  schemaVersion,
  csrfToken,
  executors,
  onClose,
  onRetry,
}: Props) {
  const followedLink = useRef(false)
  const idNode = useRef<HTMLParagraphElement | null>(null)
  const seenId = useRef(id)
  useEffect(() => {
    if (seenId.current !== id && id !== undefined) {
      followedLink.current = false
      if (openedByKeyboard()) {
        if (idNode.current?.textContent === id) {
          idNode.current.focus()
        } else {
          followedLink.current = true
        }
      }
    }
    seenId.current = id
  }, [id])
  const focusFollowed = (node: HTMLParagraphElement | null) => {
    idNode.current = node
    if (node !== null && followedLink.current) {
      followedLink.current = false
      if (openedByKeyboard()) {
        node.focus()
      }
    }
  }
  if (id === undefined) {
    return (
      <aside aria-label="Workflow detail" data-pane="empty" className={`${paneClass} text-muted`}>
        <p className="flex items-center gap-2">
          <MousePointerClick aria-hidden="true" size={16} /> Select a workflow to see its detail.
        </p>
      </aside>
    )
  }
  if (error !== null && error.kind === 'not_found') {
    return <MissingPane id={id} onClose={onClose} />
  }
  if (error !== null && workflow === undefined) {
    return (
      <aside aria-label="Workflow detail" data-pane="error" className={paneClass}>
        <IdLine id={id} onClose={onClose} />
        <div className="mt-3">
          <ListError error={error} onRetry={onRetry} />
        </div>
      </aside>
    )
  }
  if (workflow === undefined) {
    return (
      <aside aria-label="Workflow detail" data-pane="loading" className={paneClass}>
        <IdLine id={id} onClose={onClose} />
        <p role="status" className="mt-3 flex items-center gap-2 text-muted">
          <LoaderCircle aria-hidden="true" size={14} className="spin" /> Loading workflow
        </p>
      </aside>
    )
  }
  return (
    <aside
      aria-label="Workflow detail"
      data-pane="selected"
      data-stale={error !== null}
      className={paneClass}
    >
      {error !== null && (
        <StaleBanner error={error} updatedAt={updatedAt} onRetry={onRetry} what="detail" />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <StatusLabel status={workflow.status} />
        <h2 className="min-w-0 break-words text-[16px] font-semibold">
          <Untrusted text={workflow.name} />
        </h2>
      </div>
      <div className="mt-2">
        <IdLine id={workflow.id} onClose={onClose} idRef={focusFollowed} />
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <CopyId id={workflow.id} />
      </div>
      {failedStatuses.has(workflow.status) && <FailureBlock workflow={workflow} />}
      <Chips workflow={workflow} asOfMs={asOfMs} />
      {workflow.status === 'ENQUEUED' && <EnqueuedHint executors={executors} workflow={workflow} />}
      <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
        <dt className="text-muted">Created</dt>
        <dd className="break-all font-mono">{when(workflow.createdAt)}</dd>
        <dt className="text-muted">Completed</dt>
        <dd className="break-all font-mono">{when(workflow.completedAt)}</dd>
      </dl>
      <ActionBar
        key={workflow.id}
        connectionId={connectionId}
        workflow={workflow}
        role={actorRole}
        schemaVersion={schemaVersion}
        csrfToken={csrfToken}
      />
      <DetailTabs
        key={`tabs-${workflow.id}`}
        connectionId={connectionId}
        workflow={workflow}
        asOfMs={asOfMs}
      />
    </aside>
  )
}

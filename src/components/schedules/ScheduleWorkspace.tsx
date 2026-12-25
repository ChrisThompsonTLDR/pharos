import { Link } from '@tanstack/react-router'
import { CalendarPlus, CircleAlert, CircleCheck } from 'lucide-react'
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ScheduleListResponse } from '../../schedules/client'
import type { Finished } from '../../schedules/outcome'
import { createAvailability } from '../../server/actions/scheduleRules'
import type { Role } from '../../server/auth/policy'
import { tapLink } from '../responsive/touch'
import { Untrusted } from '../Untrusted'
import { buttonClass } from '../workflows/actionStyles'
import { searchForNewWorkflow } from '../workflows/ForkedNotice'
import { BackfillForm } from './BackfillForm'
import { ScheduleConfirm } from './ScheduleConfirm'
import { ScheduleForm } from './ScheduleForm'
import { type RowAction, ScheduleTable } from './ScheduleTable'

type Props = {
  schedules: ScheduleListResponse['schedules']
  role: Role
  schemaVersion: number
  csrfToken: string | null
  empty: ReactNode
}

type Open =
  | { kind: 'create'; opener: HTMLButtonElement | null }
  | { kind: RowAction; name: string; opener: HTMLButtonElement | null }

export function ScheduleWorkspace({ schedules, role, schemaVersion, csrfToken, empty }: Props) {
  const [open, setOpen] = useState<Open | null>(null)
  const [finished, setFinished] = useState<Finished | null>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  const reasonId = useId()
  const create = createAvailability(role, schemaVersion)
  const resultNotice = useRef<HTMLDivElement>(null)
  const controls = useMemo(
    () => ({
      role,
      schemaVersion,
      onOpen: (action: RowAction, name: string, button: HTMLButtonElement) => {
        setFinished(null)
        setOpen({ kind: action, name, opener: button })
      },
    }),
    [role, schemaVersion],
  )

  useEffect(() => {
    if (finished !== null) {
      resultNotice.current?.focus()
    }
  }, [finished])

  function close() {
    const opener = open?.opener ?? null
    setOpen(null)
    opener?.focus()
  }

  function done(result: Finished) {
    setOpen(null)
    setFinished(result)
  }

  return (
    <div data-slot="schedule-workspace">
      <section aria-label="Create a schedule" className="mb-3 text-[13px]">
        <button
          ref={createButton}
          type="button"
          data-create="schedule"
          data-available={create.enabled}
          disabled={!create.enabled}
          aria-describedby={create.enabled ? undefined : reasonId}
          onClick={(event) => {
            setFinished(null)
            setOpen({ kind: 'create', opener: event.currentTarget })
          }}
          className={buttonClass}
        >
          <CalendarPlus aria-hidden="true" size={14} /> Create schedule
        </button>
        {!create.enabled && (
          <p
            id={reasonId}
            data-reason="create"
            className="mt-[2px] max-w-[28rem] text-[12px] text-muted"
          >
            {create.reason}
          </p>
        )}
      </section>
      {finished !== null && (
        <div
          ref={resultNotice}
          tabIndex={-1}
          data-action-done={finished.action}
          data-tone={finished.tone}
          className="mb-3"
        >
          <p
            role="status"
            className={`flex items-start gap-[6px] font-semibold ${finished.tone === 'done' ? 'text-ok' : 'text-warn'}`}
          >
            {finished.tone === 'done' ? (
              <CircleCheck aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
            ) : (
              <CircleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
            )}
            <span className="min-w-0 break-words">{finished.message}</span>
          </p>
          {finished.workflowId !== null && (
            <p className="mt-1 text-[13px]">
              New workflow:{' '}
              <Link
                to="/workflows"
                search={(previous) => searchForNewWorkflow(previous, finished.workflowId as string)}
                data-trigger-link
                className={`break-all font-mono text-accent underline ${tapLink}`}
              >
                <Untrusted text={finished.workflowId} />
              </Link>
            </p>
          )}
        </div>
      )}
      {open?.kind === 'create' && (
        <ScheduleForm
          mode="create"
          name={null}
          csrfToken={csrfToken}
          onClose={close}
          onDone={done}
        />
      )}
      {open !== null && open.kind !== 'create' && open.kind === 'update' && (
        <ScheduleForm
          mode="update"
          name={open.name}
          csrfToken={csrfToken}
          onClose={close}
          onDone={done}
        />
      )}
      {open !== null && open.kind === 'backfill' && (
        <BackfillForm
          key={`backfill:${open.name}`}
          name={open.name}
          csrfToken={csrfToken}
          onClose={close}
          onDone={done}
        />
      )}
      {open !== null &&
        (open.kind === 'pause' ||
          open.kind === 'resume' ||
          open.kind === 'delete' ||
          open.kind === 'trigger') && (
          <ScheduleConfirm
            key={`${open.kind}:${open.name}`}
            action={open.kind}
            name={open.name}
            csrfToken={csrfToken}
            onClose={close}
            onDone={done}
          />
        )}
      {schedules.length === 0 ? empty : <ScheduleTable schedules={schedules} controls={controls} />}
    </div>
  )
}

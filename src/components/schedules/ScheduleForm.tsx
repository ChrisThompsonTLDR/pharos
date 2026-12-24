import { useQueryClient } from '@tanstack/react-query'
import { CalendarPlus, CircleAlert, Pencil } from 'lucide-react'
import { useId, useState } from 'react'
import { postScheduleAction } from '../../schedules/actions'
import { type Finished, finishedFrom, messageOf, settledByError } from '../../schedules/outcome'
import { ownerEvidence as evidenceOf, useScheduleContext } from '../../schedules/useScheduleContext'
import {
  PortableJsonError,
  parsePortableContext,
  scheduleContextNote,
} from '../../server/actions/portable'
import {
  type ApplicationEvidence,
  languageOfApplication,
  languageRefusal,
  scheduleRefusal,
} from '../../server/actions/scheduleRules'
import type { ApplicationLanguages, ScheduleSummary } from '../../server/dbos/read'
import { ActionError } from '../../workflows/actions'
import { newRequestId } from '../../workflows/requestId'
import {
  DialogButtons,
  DialogError,
  DialogLoading,
  ScheduleDialog,
  useDialogIds,
} from './ScheduleDialog'

type Props = {
  mode: 'create' | 'update'
  name: string | null
  csrfToken: string | null
  onClose: () => void
  onDone: (finished: Finished) => void
}

const inputClass =
  'mt-1 w-full max-w-[32rem] rounded-ui border border-control bg-surface px-[8px] py-[4px] font-mono'

type Initial = {
  name: string
  workflowName: string
  application: string
  cron: string
  timezone: string
  queue: string
  automaticBackfill: boolean
}

const blank: Initial = {
  name: '',
  workflowName: '',
  application: '',
  cron: '',
  timezone: '',
  queue: '',
  automaticBackfill: false,
}

function checkContext(text: string): string | null {
  try {
    parsePortableContext(text)
    return null
  } catch (error) {
    if (error instanceof PortableJsonError) {
      return error.message
    }
    throw error
  }
}

type BodyProps = Props & {
  schedule: ScheduleSummary | null
  ownerEvidence: ApplicationEvidence | undefined
  scope: string | null
  applications: ApplicationLanguages[]
  timeZone: string
  titleId: string
  warningId: string
  busy: boolean
  setBusy: (busy: boolean) => void
}

function FormBody(props: BodyProps) {
  const { mode, csrfToken, onClose, onDone, schedule, scope, applications, timeZone } = props
  const { ownerEvidence } = props
  const { busy, setBusy } = props
  const queryClient = useQueryClient()
  const initial: Initial =
    schedule === null
      ? blank
      : {
          name: schedule.name,
          workflowName: schedule.workflow,
          application: schedule.application ?? '',
          cron: schedule.cron,
          timezone: schedule.timezone ?? '',
          queue: schedule.queue ?? '',
          automaticBackfill: schedule.automaticBackfill,
        }
  const [name, setName] = useState(initial.name)
  const [workflowName, setWorkflowName] = useState(initial.workflowName)
  const [application, setApplication] = useState(initial.application)
  const [cron, setCron] = useState(initial.cron)
  const [timezone, setTimezone] = useState(initial.timezone)
  const [queue, setQueue] = useState(initial.queue)
  const [automaticBackfill, setAutomaticBackfill] = useState(initial.automaticBackfill)
  const [replaceContext, setReplaceContext] = useState(mode === 'create')
  const [contextText, setContextText] = useState(mode === 'create' ? 'null' : '')
  const [requestId, setRequestId] = useState(newRequestId)
  const [failed, setFailed] = useState<string | null>(null)
  const ids = {
    name: useId(),
    workflow: useId(),
    application: useId(),
    cron: useId(),
    timezone: useId(),
    queue: useId(),
    backfill: useId(),
    replace: useId(),
    context: useId(),
    problem: useId(),
    applications: useId(),
  }
  const creating = mode === 'create'
  const trimmed = {
    name: name.trim(),
    workflowName: workflowName.trim(),
    application: application.trim(),
    cron: cron.trim(),
    timezone: timezone.trim(),
    queue: queue.trim(),
  }
  const contextProblem = replaceContext ? checkContext(contextText) : null
  const found = applications.find((entry) => entry.name === trimmed.application)
  const applicationVerdict =
    creating && trimmed.application !== ''
      ? languageOfApplication(trimmed.application, {
          typescript: found?.typescript ?? 0,
          python: found?.python ?? 0,
        })
      : null
  const refusal = creating
    ? applicationVerdict === null
      ? null
      : languageRefusal('create', applicationVerdict)
    : schedule === null
      ? null
      : scheduleRefusal('update', schedule, ownerEvidence)

  const changes: Record<string, unknown> = {}
  if (!creating) {
    if (trimmed.cron !== initial.cron) changes.cron = trimmed.cron
    if (trimmed.timezone !== initial.timezone) {
      changes.timezone = trimmed.timezone === '' ? null : trimmed.timezone
    }
    if (trimmed.queue !== initial.queue)
      changes.queueName = trimmed.queue === '' ? null : trimmed.queue
    if (automaticBackfill !== initial.automaticBackfill)
      changes.automaticBackfill = automaticBackfill
    if (replaceContext) changes.context = contextText
  }
  const complete = creating
    ? trimmed.name !== '' &&
      trimmed.workflowName !== '' &&
      trimmed.application !== '' &&
      trimmed.cron !== ''
    : trimmed.cron !== ''
  const ready =
    complete &&
    refusal === null &&
    contextProblem === null &&
    (creating || (scope !== null && Object.keys(changes).length > 0))

  function typed(set: (value: string) => void) {
    return (event: { target: { value: string } }) => {
      set(event.target.value)
      setRequestId(newRequestId())
      setFailed(null)
    }
  }

  async function confirm() {
    setBusy(true)
    setFailed(null)
    const targetName = creating ? trimmed.name : (schedule?.name ?? '')
    try {
      const outcome = creating
        ? await postScheduleAction('create', csrfToken, {
            name: trimmed.name,
            workflowName: trimmed.workflowName,
            application: trimmed.application,
            cron: trimmed.cron,
            ...(trimmed.timezone === '' ? {} : { timezone: trimmed.timezone }),
            ...(trimmed.queue === '' ? {} : { queueName: trimmed.queue }),
            automaticBackfill,
            context: contextText,
            requestId,
            expectedCount: 1,
          })
        : await postScheduleAction('update', csrfToken, {
            name: targetName,
            scope,
            ...changes,
            requestId,
            expectedCount: 1,
          })
      await queryClient.invalidateQueries({ queryKey: ['schedules'] })
      onDone(finishedFrom(outcome))
    } catch (error) {
      const settled = settledByError(mode, error)
      if (settled !== null) {
        await queryClient.invalidateQueries({ queryKey: ['schedules'] })
        onDone(settled)
        return
      }
      setFailed(
        error instanceof ActionError && error.kind === 'count_changed'
          ? `${error.message} Close this and open it again to see the current values.`
          : messageOf(error),
      )
      setBusy(false)
    }
  }

  const Icon = creating ? CalendarPlus : Pencil
  const label = creating ? 'create' : 'save changes to'
  return (
    <>
      {creating && (
        <>
          <div className="mt-2">
            <label htmlFor={ids.name} className="block">
              Schedule name
            </label>
            <input
              id={ids.name}
              data-schedule-name-input
              type="text"
              value={name}
              maxLength={256}
              disabled={busy}
              placeholder="billing-nightly-report"
              onChange={typed(setName)}
              className={inputClass}
            />
          </div>
          <div className="mt-2">
            <label htmlFor={ids.workflow} className="block">
              Workflow name
            </label>
            <input
              id={ids.workflow}
              data-schedule-workflow-input
              type="text"
              value={workflowName}
              maxLength={256}
              disabled={busy}
              placeholder="nightly_report"
              onChange={typed(setWorkflowName)}
              className={inputClass}
            />
          </div>
          <div className="mt-2">
            <label htmlFor={ids.application} className="block">
              Application
            </label>
            <input
              id={ids.application}
              data-schedule-application-input
              type="text"
              value={application}
              maxLength={256}
              disabled={busy}
              list={ids.applications}
              aria-describedby={`${ids.application}-verdict`}
              onChange={typed(setApplication)}
              className={inputClass}
            />
            <datalist id={ids.applications} data-known-applications>
              {applications.map((entry) => (
                <option key={entry.name} value={entry.name} />
              ))}
            </datalist>
            <p
              id={`${ids.application}-verdict`}
              data-application-verdict={applicationVerdict?.language ?? 'none'}
              className="mt-1 text-[12px] text-muted"
            >
              {applicationVerdict === null
                ? 'The app decides from the recorded workflows of this application whether it is a TypeScript application. It never guesses.'
                : applicationVerdict.language === 'typescript'
                  ? `The recorded workflows of ${trimmed.application} are written by TypeScript.`
                  : 'reason' in applicationVerdict
                    ? `Not allowed: ${applicationVerdict.reason}.`
                    : ''}
            </p>
          </div>
        </>
      )}
      <div className="mt-2">
        <label htmlFor={ids.cron} className="block">
          Cron
        </label>
        <input
          id={ids.cron}
          data-schedule-cron-input
          type="text"
          value={cron}
          maxLength={256}
          disabled={busy}
          placeholder="0 3 * * *"
          onChange={typed(setCron)}
          className={inputClass}
        />
        <p className="mt-1 text-[12px] text-muted">
          Five fields, or six with seconds first. DBOS checks it and the answer is shown here.
        </p>
      </div>
      <div className="mt-2">
        <label htmlFor={ids.timezone} className="block">
          Time zone (optional)
        </label>
        <input
          id={ids.timezone}
          data-schedule-timezone-input
          type="text"
          value={timezone}
          maxLength={256}
          disabled={busy}
          placeholder="America/New_York"
          onChange={typed(setTimezone)}
          className={inputClass}
        />
        <p className="mt-1 text-[12px] text-muted">
          An IANA name. Empty means none is stored, and the application reads the cron in its own
          local time zone.
          {creating ? '' : ` Clearing it stores none; this app server's zone is ${timeZone}.`}
        </p>
      </div>
      <div className="mt-2">
        <label htmlFor={ids.queue} className="block">
          Queue (optional)
        </label>
        <input
          id={ids.queue}
          data-schedule-queue-input
          type="text"
          value={queue}
          maxLength={256}
          disabled={busy}
          placeholder="none (the internal queue)"
          onChange={typed(setQueue)}
          className={inputClass}
        />
      </div>
      <label className="mt-2 flex items-center gap-2" htmlFor={ids.backfill}>
        <input
          id={ids.backfill}
          data-schedule-backfill-input
          type="checkbox"
          checked={automaticBackfill}
          disabled={busy}
          onChange={(event) => {
            setAutomaticBackfill(event.target.checked)
            setRequestId(newRequestId())
          }}
        />
        When an application starts running this schedule, backfill the runs missed since it last
        fired
      </label>
      <div className="mt-2">
        {!creating && (
          <label className="flex items-center gap-2" htmlFor={ids.replace}>
            <input
              id={ids.replace}
              data-schedule-replace-context
              type="checkbox"
              checked={replaceContext}
              disabled={busy}
              onChange={(event) => {
                setReplaceContext(event.target.checked)
                setRequestId(newRequestId())
              }}
            />
            Replace the context (the stored one is never shown)
          </label>
        )}
        {replaceContext && (
          <>
            <label htmlFor={ids.context} className="mt-1 block">
              Context, as JSON
            </label>
            <textarea
              id={ids.context}
              data-schedule-context-input
              value={contextText}
              rows={3}
              disabled={busy}
              spellCheck={false}
              aria-invalid={contextProblem !== null}
              aria-describedby={ids.problem}
              placeholder='{"audience": "ops"}'
              onChange={typed(setContextText)}
              className={inputClass}
            />
            <p className="mt-1 text-[12px] text-muted" data-context-note>
              {scheduleContextNote} It is written through the DBOS client in the TypeScript default
              (superjson) format, which a Python application cannot read.
            </p>
            <div id={ids.problem} aria-live="polite" data-json-region>
              {contextProblem !== null && (
                <p
                  data-json-error
                  className="mt-1 flex items-start gap-[6px] text-[12px] font-semibold text-danger"
                >
                  <CircleAlert aria-hidden="true" size={14} className="mt-[1px] shrink-0" />
                  <span className="min-w-0 break-words">{contextProblem}</span>
                </p>
              )}
            </div>
          </>
        )}
      </div>
      <div className="mt-2" data-schedule-preview id={props.warningId}>
        <p>
          {creating ? (
            <>
              This creates <strong>1 schedule</strong>
              {trimmed.application === '' ? '' : ` for application ${trimmed.application}`}, ACTIVE
              at once, so its application starts firing it at the next tick.
            </>
          ) : (
            <>
              This changes{' '}
              <strong>
                {Object.keys(changes).length === 1
                  ? '1 field'
                  : `${Object.keys(changes).length} fields`}
              </strong>{' '}
              of {schedule?.name}
              {Object.keys(changes).length === 0
                ? '. Change something first'
                : `: ${Object.keys(changes).join(', ')}`}
              .
            </>
          )}
        </p>
      </div>
      {refusal !== null && <DialogError kind="refused" message={refusal} />}
      {failed !== null && <DialogError message={failed} />}
      <DialogButtons
        confirm={{
          kind: mode,
          label: `Confirm: ${label} ${creating ? trimmed.name || '(no name yet)' : (schedule?.name ?? '')}`,
          disabled: !ready,
          busy,
          icon: <Icon aria-hidden="true" size={14} />,
          onClick: () => void confirm(),
        }}
        cancel={{
          label: creating ? 'Do not create' : 'Do not change',
          disabled: busy,
          onClick: onClose,
        }}
      />
    </>
  )
}

export function ScheduleForm(props: Props) {
  const { mode, name, onClose } = props
  const { titleId, warningId } = useDialogIds()
  const [busy, setBusy] = useState(false)
  const loaded = useScheduleContext(
    mode === 'create' ? { applications: true } : { name: name ?? '' },
    0,
  )
  const view = loaded.state === 'ready' ? loaded.view : null
  const missing = mode === 'update' && view !== null && view.schedule === null
  return (
    <ScheduleDialog
      kind={mode}
      title={mode === 'create' ? 'Create a schedule?' : `Edit ${name}?`}
      busy={busy}
      titleId={titleId}
      describedBy={view === null || missing ? undefined : warningId}
      onClose={onClose}
    >
      {loaded.state === 'loading' && <DialogLoading what="Reading the database" />}
      {loaded.state === 'failed' && <DialogError message={loaded.message} />}
      {missing && (
        <DialogError
          kind="not_found"
          message={`No schedule named ${name} exists in this database. It may have been deleted.`}
        />
      )}
      {view !== null && !missing && (
        <FormBody
          {...props}
          schedule={view.schedule}
          ownerEvidence={mode === 'update' ? evidenceOf(view) : undefined}
          scope={mode === 'create' ? null : view.scope}
          applications={view.applications}
          timeZone={view.timeZone}
          titleId={titleId}
          warningId={warningId}
          busy={busy}
          setBusy={setBusy}
        />
      )}
    </ScheduleDialog>
  )
}

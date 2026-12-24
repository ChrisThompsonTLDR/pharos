import { useQueryClient } from '@tanstack/react-query'
import { History } from 'lucide-react'
import { useState } from 'react'
import {
  fetchScheduleContext,
  postScheduleAction,
  type ScheduleContextView,
} from '../../schedules/actions'
import { type Finished, finishedFrom, messageOf, settledByError } from '../../schedules/outcome'
import { ownerEvidence, useScheduleContext } from '../../schedules/useScheduleContext'
import { backfillCap, backfillMaxDays, scheduleRefusal } from '../../server/actions/scheduleRules'
import { ActionError } from '../../workflows/actions'
import { newRequestId } from '../../workflows/requestId'
import { buttonClass } from '../workflows/actionStyles'
import {
  DialogButtons,
  DialogError,
  DialogLoading,
  ScheduleDialog,
  useDialogIds,
} from './ScheduleDialog'
import { ScheduleFacts } from './ScheduleFacts'

type Props = {
  name: string
  csrfToken: string | null
  onClose: () => void
  onDone: (finished: Finished) => void
}

type Counted =
  | { state: 'none' }
  | { state: 'counting' }
  | { state: 'counted'; count: number; scope: string; start: string; end: string }
  | { state: 'unusable'; message: string }

const inputClass =
  'mt-1 w-full max-w-[16rem] rounded-ui border border-control bg-surface px-[8px] py-[4px] font-mono'

function instantOf(local: string): string | null {
  const found = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?$/.exec(local)
  return found === null ? null : `${found[1]}${found[2] ?? ':00'}Z`
}

export function BackfillForm({ name, csrfToken, onClose, onDone }: Props) {
  const queryClient = useQueryClient()
  const { titleId, warningId } = useDialogIds()
  const loaded = useScheduleContext({ name }, 0)
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [counted, setCounted] = useState<Counted>({ state: 'none' })
  const [requestId, setRequestId] = useState(newRequestId)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const view: ScheduleContextView | null = loaded.state === 'ready' ? loaded.view : null
  const schedule = view?.schedule ?? null
  const refusal =
    schedule === null
      ? null
      : scheduleRefusal('backfill', schedule, ownerEvidence(view as ScheduleContextView))
  const startInstant = instantOf(start)
  const endInstant = instantOf(end)

  function edit(set: (value: string) => void) {
    return (event: { target: { value: string } }) => {
      set(event.target.value)
      setCounted({ state: 'none' })
      setRequestId(newRequestId())
      setFailed(null)
    }
  }

  async function count() {
    if (startInstant === null || endInstant === null) {
      return
    }
    setCounted({ state: 'counting' })
    setFailed(null)
    try {
      const result = await fetchScheduleContext(
        { name, range: { start: startInstant, end: endInstant } },
        new AbortController().signal,
      )
      const ticks = result.ticks
      if (result.schedule === null || result.scope === null || ticks === null) {
        setCounted({ state: 'unusable', message: `No schedule named ${name} exists any more.` })
      } else if ('problem' in ticks) {
        setCounted({ state: 'unusable', message: ticks.problem })
      } else if (ticks.capped) {
        setCounted({
          state: 'unusable',
          message: `This range holds more than ${backfillCap.toLocaleString('en-US')} runs, which is more than one backfill may enqueue. Choose a shorter range.`,
        })
      } else if (ticks.count === 0) {
        setCounted({
          state: 'unusable',
          message: 'No run of this schedule falls in this range, so nothing would be enqueued.',
        })
      } else {
        setCounted({
          state: 'counted',
          count: ticks.count,
          scope: result.scope,
          start: startInstant,
          end: endInstant,
        })
      }
    } catch (error) {
      setCounted({ state: 'unusable', message: messageOf(error) })
    }
  }

  async function confirm() {
    if (counted.state !== 'counted') {
      return
    }
    setBusy(true)
    setFailed(null)
    try {
      const outcome = await postScheduleAction('backfill', csrfToken, {
        name,
        requestId,
        scope: counted.scope,
        start: counted.start,
        end: counted.end,
        expectedCount: counted.count,
      })
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['schedules'] }),
        queryClient.invalidateQueries({ queryKey: ['workflows'] }),
      ])
      onDone(finishedFrom(outcome))
    } catch (error) {
      const settled = settledByError('backfill', error)
      if (settled !== null) {
        await queryClient.invalidateQueries({ queryKey: ['schedules'] })
        onDone(settled)
        return
      }
      if (error instanceof ActionError && error.kind === 'count_changed') {
        setCounted({ state: 'none' })
      }
      setFailed(messageOf(error))
      setBusy(false)
    }
  }

  return (
    <ScheduleDialog
      kind="backfill"
      title={`Backfill ${name}?`}
      busy={busy}
      titleId={titleId}
      describedBy={schedule === null ? undefined : warningId}
      onClose={onClose}
    >
      {loaded.state === 'loading' && <DialogLoading what="Reading the schedule" />}
      {loaded.state === 'failed' && <DialogError message={loaded.message} />}
      {view !== null && schedule === null && (
        <DialogError
          kind="not_found"
          message={`No schedule named ${name} exists in this database. It may have been deleted.`}
        />
      )}
      {schedule !== null && (
        <>
          <ScheduleFacts schedule={schedule} timeZone={view?.timeZone ?? null} />
          <div id={warningId}>
            <p className="mt-2" data-consequence="backfill">
              A backfill enqueues one workflow for every cron tick between the start and the end,
              each as an ENQUEUED run for the latest application version of{' '}
              {schedule.application ?? 'its application'}. A run that already exists is left as it
              is, so repeating the same range adds nothing. The end cannot be in the future, because
              DBOS would run the ticks still to come now and the scheduler would skip them when due.
              The range is at most {backfillMaxDays} days and {backfillCap.toLocaleString('en-US')}{' '}
              runs.
            </p>
            <p className="mt-2 text-muted" data-backfill-times>
              The start and the end are in UTC. The cron is read in{' '}
              {schedule.timezone ??
                `${view?.timeZone ?? 'the time zone of this app server'} (the time zone of this app server, since none is stored)`}
              .
            </p>
          </div>
          {refusal !== null && <DialogError kind="refused" message={refusal} />}
          <div className="mt-2 flex flex-wrap gap-4">
            <label className="block">
              Start (UTC)
              <input
                type="datetime-local"
                data-backfill-start
                max={new Date().toISOString().slice(0, 16)}
                value={start}
                disabled={busy || refusal !== null}
                onChange={edit(setStart)}
                className={`${inputClass} block`}
              />
            </label>
            <label className="block">
              End (UTC)
              <input
                type="datetime-local"
                data-backfill-end
                max={new Date().toISOString().slice(0, 16)}
                value={end}
                disabled={busy || refusal !== null}
                onChange={edit(setEnd)}
                className={`${inputClass} block`}
              />
            </label>
          </div>
          <div className="mt-2">
            <button
              type="button"
              data-backfill-count
              disabled={
                busy ||
                refusal !== null ||
                startInstant === null ||
                endInstant === null ||
                counted.state === 'counting'
              }
              onClick={() => void count()}
              className={buttonClass}
            >
              Count the runs
            </button>
          </div>
          {counted.state === 'counting' && <DialogLoading what="Counting the runs in this range" />}
          {counted.state === 'counted' && (
            <p role="status" className="mt-2" data-backfill-runs={counted.count}>
              This enqueues{' '}
              <strong>{counted.count === 1 ? '1 run' : `${counted.count} runs`}</strong>.
            </p>
          )}
          {counted.state === 'unusable' && (
            <DialogError kind="unusable" message={counted.message} />
          )}
        </>
      )}
      {failed !== null && <DialogError message={failed} />}
      <DialogButtons
        confirm={{
          kind: 'backfill',
          label:
            counted.state === 'counted'
              ? `Confirm: backfill ${counted.count === 1 ? '1 run' : `${counted.count} runs`}`
              : 'Confirm backfill',
          disabled: counted.state !== 'counted' || refusal !== null,
          busy,
          icon: <History aria-hidden="true" size={14} />,
          onClick: () => void confirm(),
        }}
        cancel={{ label: 'Do not backfill', disabled: busy, onClick: onClose }}
      />
    </ScheduleDialog>
  )
}

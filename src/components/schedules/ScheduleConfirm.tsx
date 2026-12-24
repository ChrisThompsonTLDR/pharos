import { useQueryClient } from '@tanstack/react-query'
import { CirclePause, CirclePlay, Play, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { postScheduleAction, type ScheduleContextView } from '../../schedules/actions'
import { type Finished, finishedFrom, messageOf, settledByError } from '../../schedules/outcome'
import { ownerEvidence, useScheduleContext } from '../../schedules/useScheduleContext'
import { scheduleActionLabel, scheduleRefusal } from '../../server/actions/scheduleRules'
import type { ScheduleSummary } from '../../server/dbos/read'
import { escapeInvisible } from '../../untrusted/escapeInvisible'
import { ActionError } from '../../workflows/actions'
import { newRequestId } from '../../workflows/requestId'
import { Untrusted } from '../Untrusted'
import {
  DialogButtons,
  DialogError,
  DialogLoading,
  DialogWarning,
  ScheduleDialog,
  useDialogIds,
} from './ScheduleDialog'
import { ScheduleFacts } from './ScheduleFacts'

type Action = 'pause' | 'resume' | 'delete' | 'trigger'

type Props = {
  action: Action
  name: string
  csrfToken: string | null
  onClose: () => void
  onDone: (finished: Finished) => void
}

const icons = { pause: CirclePause, resume: CirclePlay, delete: Trash2, trigger: Play }
const titles: Record<Action, (name: string) => string> = {
  pause: (name) => `Pause ${escapeInvisible(name)}?`,
  resume: (name) => `Resume ${escapeInvisible(name)}?`,
  delete: (name) => `Delete ${escapeInvisible(name)} permanently?`,
  trigger: (name) => `Trigger ${escapeInvisible(name)} now?`,
}
const cancelLabels: Record<Action, string> = {
  pause: 'Do not pause',
  resume: 'Do not resume',
  delete: 'Do not delete',
  trigger: 'Do not trigger',
}

function Consequence({ action, schedule }: { action: Action; schedule: ScheduleSummary }) {
  switch (action) {
    case 'pause':
      return (
        <p className="mt-2" data-consequence="pause">
          While it is PAUSED no new run starts. Runs already started continue. Its cron, queue and
          context are not changed, and Resume starts it again.
        </p>
      )
    case 'resume':
      return (
        <p className="mt-2" data-consequence="resume">
          This sets it to ACTIVE, so it fires again at its next cron time.
        </p>
      )
    case 'delete':
      return (
        <p className="mt-2" data-consequence="delete">
          The schedule is removed for every application that reads this database. Workflows it
          already started are kept.
        </p>
      )
    case 'trigger':
      return (
        <ul className="mt-2 list-disc pl-5" data-consequence="trigger">
          <li>
            This starts <strong>1 run</strong> of <Untrusted text={schedule.workflow} /> now,
            outside its cron.
          </li>
          <li>
            The run is created as an ENQUEUED workflow on{' '}
            {schedule.queue === null
              ? 'the internal queue'
              : `queue ${escapeInvisible(schedule.queue)}`}
            , for the latest application version of{' '}
            {schedule.application === null
              ? 'its application'
              : escapeInvisible(schedule.application)}
            , and runs in that application.
          </li>
          <li>
            The schedule's context is passed to it as the TypeScript client stores it (superjson).
          </li>
          <li>
            DBOS gives a trigger no request key, so this confirmation works once. If the outcome is
            ever unknown, check the Workflows list before opening it again.
          </li>
        </ul>
      )
  }
}

export function ScheduleConfirm({ action, name, csrfToken, onClose, onDone }: Props) {
  const queryClient = useQueryClient()
  const { titleId, warningId } = useDialogIds()
  const [reload, setReload] = useState(0)
  const [requestId] = useState(newRequestId)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const loaded = useScheduleContext({ name }, reload)
  const Icon = icons[action]
  const label = scheduleActionLabel(action)
  const view = loaded.state === 'ready' ? loaded.view : null
  const schedule = view?.schedule ?? null
  const gone = view !== null && schedule === null
  const refusal =
    schedule === null
      ? null
      : scheduleRefusal(action, schedule, ownerEvidence(view as ScheduleContextView))
  const spent = action === 'trigger' && failed !== null
  const ready = schedule !== null && view?.scope != null && refusal === null && !spent

  async function confirm() {
    if (schedule === null || view?.scope == null) {
      return
    }
    setBusy(true)
    setNotice(null)
    setFailed(null)
    try {
      const outcome = await postScheduleAction(action, csrfToken, {
        name,
        requestId,
        scope: view.scope,
        expectedCount: 1,
      })
      await queryClient.invalidateQueries({ queryKey: ['schedules'] })
      if (action === 'trigger') {
        await queryClient.invalidateQueries({ queryKey: ['workflows'] })
      }
      onDone(finishedFrom(outcome))
    } catch (error) {
      const settled = settledByError(action, error)
      if (settled !== null) {
        await queryClient.invalidateQueries({ queryKey: ['schedules'] })
        onDone(settled)
        return
      }
      if (error instanceof ActionError && error.kind === 'count_changed') {
        setNotice(error.message)
        setReload((n) => n + 1)
      } else {
        setFailed(messageOf(error))
      }
      setBusy(false)
    }
  }

  return (
    <ScheduleDialog
      kind={action}
      title={titles[action](name)}
      busy={busy}
      titleId={titleId}
      describedBy={warningId}
      onClose={onClose}
    >
      {loaded.state === 'loading' && <DialogLoading what="Reading the schedule" />}
      {loaded.state === 'failed' && <DialogError message={loaded.message} />}
      {gone && (
        <DialogError
          kind="not_found"
          message={`No schedule named ${escapeInvisible(name)} exists in this database. It may have been deleted.`}
        />
      )}
      <div id={warningId}>
        {action === 'delete' && (
          <DialogWarning marker="permanent">
            Deletion is permanent. It cannot be undone and the schedule cannot be recovered.
          </DialogWarning>
        )}
      </div>
      {schedule !== null && (
        <>
          <ScheduleFacts schedule={schedule} timeZone={view?.timeZone ?? null} />
          <Consequence action={action} schedule={schedule} />
          {refusal !== null && <DialogError kind="refused" message={refusal} />}
        </>
      )}
      {notice !== null && <DialogError kind="count_changed" message={notice} />}
      {failed !== null && (
        <DialogError
          message={
            action === 'trigger'
              ? `${failed} Check the Workflows list, then close this and open it again to trigger once more.`
              : failed
          }
        />
      )}
      <DialogButtons
        confirm={{
          kind: action,
          label: `Confirm: ${label.toLowerCase()} ${escapeInvisible(name)}`,
          disabled: !ready,
          busy,
          icon: <Icon aria-hidden="true" size={14} />,
          onClick: () => void confirm(),
        }}
        cancel={{ label: cancelLabels[action], disabled: busy, onClick: onClose }}
      />
    </ScheduleDialog>
  )
}

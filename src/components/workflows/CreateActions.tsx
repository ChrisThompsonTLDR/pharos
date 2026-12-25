import { Link } from '@tanstack/react-router'
import { ChevronDown, CircleCheck, ListPlus, Plus, SendHorizontal } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import {
  type StandaloneAction,
  standaloneAvailability,
  standaloneLabel,
} from '../../server/actions/availability'
import type { Role } from '../../server/auth/policy'
import type { EnqueueOutcome, SendOutcome } from '../../workflows/actions'
import { tapLink } from '../responsive/touch'
import { buttonClass } from './actionStyles'
import { EnqueueForm } from './EnqueueForm'
import { searchForNewWorkflow } from './ForkedNotice'
import { SendForm } from './SendForm'

type Props = {
  role: Role
  schemaVersion: number
  csrfToken: string | null
  connectionId: string | null
}

type Done =
  | { kind: 'enqueued'; outcome: EnqueueOutcome }
  | { kind: 'sent'; outcome: SendOutcome }
  | null

const icons = { enqueue: ListPlus, send: SendHorizontal }
const actions: StandaloneAction[] = ['enqueue', 'send']

export function CreateActions({ role, schemaVersion, csrfToken, connectionId }: Props) {
  const [open, setOpen] = useState<StandaloneAction | null>(null)
  const [done, setDone] = useState<Done>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const reasonId = useId()
  const menuId = useId()
  const buttons = useRef<Record<StandaloneAction, HTMLButtonElement | null>>({
    enqueue: null,
    send: null,
  })
  function close(action: StandaloneAction) {
    setOpen(null)
    buttons.current[action]?.focus()
  }
  return (
    <section aria-label="Start work" data-slot="create-actions" className="mb-3 text-[13px]">
      <button
        type="button"
        data-create-menu
        aria-expanded={menuOpen}
        aria-controls={menuId}
        onClick={() => setMenuOpen((current) => !current)}
        className={`${buttonClass} lg:hidden`}
      >
        <Plus aria-hidden="true" size={14} /> New
        <ChevronDown aria-hidden="true" size={14} className={menuOpen ? 'rotate-180' : undefined} />
      </button>
      <ul
        id={menuId}
        className={`${menuOpen ? 'mt-2 flex' : 'hidden lg:flex'} flex-wrap gap-x-4 gap-y-2 max-lg:flex-col`}
      >
        {actions.map((action) => {
          const state = standaloneAvailability(action, role, schemaVersion)
          const Icon = icons[action]
          const reason = state.enabled ? null : state.reason
          return (
            <li key={action} data-create-item={action} className="max-w-[20rem]">
              <button
                type="button"
                ref={(node) => {
                  buttons.current[action] = node
                }}
                data-create={action}
                data-available={state.enabled}
                disabled={!state.enabled}
                aria-describedby={reason === null ? undefined : `${reasonId}-${action}`}
                onClick={() => {
                  setDone(null)
                  setOpen(action)
                }}
                className={`${buttonClass} max-lg:w-full`}
              >
                <Icon aria-hidden="true" size={14} /> {standaloneLabel(action)}
              </button>
              {reason !== null && (
                <p
                  id={`${reasonId}-${action}`}
                  data-reason={action}
                  className="mt-[2px] text-[12px] text-muted"
                >
                  {reason}
                </p>
              )}
            </li>
          )
        })}
      </ul>
      {done?.kind === 'enqueued' && (
        <div data-action-done data-enqueued={done.outcome.newWorkflowId} className="mt-2">
          <p role="status" className="flex items-start gap-[6px] font-semibold text-ok">
            <CircleCheck aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
            <span className="min-w-0 break-words">
              {`Enqueued ${done.outcome.workflowName} on queue ${done.outcome.queueName} as portable JSON. It waits as ENQUEUED until an executor picks it up.`}
            </span>
          </p>
          <p className="mt-1">
            New workflow:{' '}
            <Link
              to="/workflows"
              search={(previous) => searchForNewWorkflow(previous, done.outcome.newWorkflowId)}
              data-enqueue-link
              className={`break-all font-mono text-accent underline ${tapLink}`}
            >
              {done.outcome.newWorkflowId}
            </Link>
          </p>
        </div>
      )}
      {done?.kind === 'sent' && (
        <div data-action-done data-sent={done.outcome.destinationId} className="mt-2">
          <p role="status" className="flex items-start gap-[6px] font-semibold text-ok">
            <CircleCheck aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
            <span className="min-w-0 break-words">
              {`Sent the message as portable JSON ${done.outcome.topic === null ? 'on the default topic' : `on topic ${done.outcome.topic}`}.`}
            </span>
          </p>
          <p className="mt-1">
            Destination:{' '}
            <Link
              to="/workflows"
              search={(previous) => searchForNewWorkflow(previous, done.outcome.destinationId)}
              data-send-link
              className={`break-all font-mono text-accent underline ${tapLink}`}
            >
              {done.outcome.destinationId}
            </Link>
          </p>
        </div>
      )}
      {open === 'enqueue' && connectionId !== null && (
        <EnqueueForm
          csrfToken={csrfToken}
          connectionId={connectionId}
          onClose={() => close('enqueue')}
          onDone={(outcome) => {
            close('enqueue')
            setDone({ kind: 'enqueued', outcome })
          }}
        />
      )}
      {open === 'send' && connectionId !== null && (
        <SendForm
          csrfToken={csrfToken}
          connectionId={connectionId}
          onClose={() => close('send')}
          onDone={(outcome) => {
            close('send')
            setDone({ kind: 'sent', outcome })
          }}
        />
      )}
    </section>
  )
}

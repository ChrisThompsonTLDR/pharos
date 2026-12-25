import { CircleAlert, LoaderCircle, TriangleAlert } from 'lucide-react'
import { type ReactNode, useId, useRef } from 'react'
import { useDialogFocus } from '../dialog/useDialogFocus'
import { buttonClass } from '../workflows/actionStyles'

type FrameProps = {
  kind: string
  title: string
  busy: boolean
  describedBy?: string
  titleId: string
  onClose: () => void
  children: ReactNode
}

export function ScheduleDialog({
  kind,
  title,
  busy,
  describedBy,
  titleId,
  onClose,
  children,
}: FrameProps) {
  const panel = useRef<HTMLElement>(null)
  useDialogFocus(panel)
  return (
    <section
      ref={panel}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={describedBy}
      data-confirm={kind}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onClose()
        }
      }}
      className="mt-3 rounded-ui border border-danger p-3 text-[13px]"
    >
      <h3 id={titleId} className="font-semibold">
        {title}
      </h3>
      {children}
    </section>
  )
}

export function useDialogIds() {
  return { titleId: useId(), warningId: useId() }
}

export function DialogError({ message, kind }: { message: string; kind?: string }) {
  return (
    <p
      role="alert"
      data-action-error={kind ?? ''}
      className="mt-2 flex items-start gap-[6px] font-semibold text-danger"
    >
      <CircleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
      <span className="min-w-0 break-words">{message}</span>
    </p>
  )
}

export function DialogWarning({
  id,
  children,
  marker,
}: {
  id?: string
  children: ReactNode
  marker?: string
}) {
  return (
    <p
      id={id}
      data-warning={marker ?? ''}
      className="mt-2 flex items-start gap-[6px] font-semibold text-danger"
    >
      <TriangleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  )
}

export function DialogLoading({ what }: { what: string }) {
  return (
    <p role="status" className="mt-2 flex items-center gap-2 text-muted">
      <LoaderCircle aria-hidden="true" size={14} className="spin" /> {what}
    </p>
  )
}

export function DialogButtons({
  confirm,
  cancel,
}: {
  confirm: {
    kind: string
    label: string
    disabled: boolean
    busy: boolean
    icon: ReactNode
    onClick: () => void
  }
  cancel: { label: string; disabled: boolean; onClick: () => void }
}) {
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      <button
        type="button"
        data-confirm-action={confirm.kind}
        disabled={confirm.disabled || confirm.busy}
        onClick={confirm.onClick}
        className={buttonClass}
      >
        {confirm.busy ? (
          <LoaderCircle aria-hidden="true" size={14} className="spin" />
        ) : (
          confirm.icon
        )}
        {confirm.label}
      </button>
      <button
        type="button"
        disabled={cancel.disabled}
        onClick={cancel.onClick}
        className={buttonClass}
      >
        {cancel.label}
      </button>
    </div>
  )
}

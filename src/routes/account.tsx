import { createFileRoute, useRouteContext } from '@tanstack/react-router'
import { KeyRound } from 'lucide-react'
import { type FormEvent, useRef, useState } from 'react'
import { changePassword } from '../auth/session'
import { useFocusAfterBusy } from '../components/dialog/focusReturn'
import { minPasswordLength } from '../server/auth/passwordLimits'

export const Route = createFileRoute('/account')({ component: AccountPage })

const field = 'rounded-ui border border-control bg-surface px-[8px] py-[6px] text-ink'
const button = 'rounded-ui border border-line px-3 py-[4px] font-semibold disabled:opacity-60'

function AccountPage() {
  const { session } = useRouteContext({ from: '__root__' })
  if (session.authMode !== 'local' || session.csrfToken === null) {
    return (
      <section className="p-4">
        <h1 className="text-base font-semibold">Account</h1>
        <p className="mt-2 text-muted" data-testid="account-unavailable">
          Passwords are managed here only for local sign-in.
        </p>
      </section>
    )
  }
  return <PasswordForm csrfToken={session.csrfToken} />
}

function PasswordForm({ csrfToken }: { csrfToken: string }) {
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const outcome = useRef<HTMLParagraphElement>(null)
  useFocusAfterBusy(busy, outcome)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const next = String(data.get('newPassword'))
    setError(null)
    setNotice(null)
    if (next !== String(data.get('confirmPassword'))) {
      setError('The new password and its confirmation are different')
      return
    }
    setBusy(true)
    try {
      const refusal = await changePassword(csrfToken, String(data.get('currentPassword')), next)
      if (refusal === null) {
        setNotice('Password changed. Your other sessions were signed out.')
        form.reset()
      } else {
        setError(refusal)
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="flex flex-col gap-4 p-4">
      <h1 className="flex items-center gap-2 text-base font-semibold">
        <KeyRound aria-hidden="true" size={18} /> Change password
      </h1>
      {error !== null && (
        <p
          ref={outcome}
          tabIndex={-1}
          role="alert"
          className="rounded-ui border border-danger p-2 text-danger"
        >
          {error}
        </p>
      )}
      {notice !== null && (
        <p ref={outcome} tabIndex={-1} role="status" className="rounded-ui border border-line p-2">
          {notice}
        </p>
      )}
      <form
        onSubmit={submit}
        aria-label="Change your password"
        className="flex max-w-sm flex-col gap-3 rounded-ui border border-line bg-surface p-3"
      >
        <label className="flex flex-col gap-1">
          Current password
          <input
            name="currentPassword"
            type="password"
            autoComplete="current-password"
            required
            className={field}
          />
        </label>
        <label className="flex flex-col gap-1">
          New password
          <input
            name="newPassword"
            type="password"
            autoComplete="new-password"
            minLength={minPasswordLength}
            required
            className={field}
          />
        </label>
        <label className="flex flex-col gap-1">
          Confirm new password
          <input
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            required
            className={field}
          />
        </label>
        <p className="text-muted">At least {minPasswordLength} characters.</p>
        <button type="submit" disabled={busy} className={`${button} bg-accent text-surface`}>
          Change password
        </button>
      </form>
    </section>
  )
}

import { createFileRoute, redirect } from '@tanstack/react-router'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { signIn } from '../auth/session'
import { useFocusAfterBusy } from '../components/dialog/focusReturn'
import { tapLink } from '../components/responsive/touch'
import { BrandMark } from '../components/shell/BrandMark'
import { InsecureContextNotice } from '../components/shell/InsecureContextNotice'
import { safeNext } from '../server/auth/cookies'
import { isOidcFailure, oidcFailures } from '../server/auth/oidc-failures'

export const Route = createFileRoute('/login')({
  validateSearch: (search: Record<string, unknown>): { next?: string; error?: string } => ({
    ...(typeof search.next === 'string' ? { next: search.next } : {}),
    ...(typeof search.error === 'string' ? { error: search.error } : {}),
  }),
  beforeLoad: ({ context, search }) => {
    if (context.session.user !== null) {
      throw redirect({ href: safeNext(search.next ?? null) })
    }
  },
  component: LoginPage,
})

const field = 'w-full rounded-ui border border-control bg-surface px-[8px] py-[6px] text-ink'

function OidcSignIn({ next, error }: { next: string | undefined; error: string | undefined }) {
  const href = `/api/auth/oidc/login?next=${encodeURIComponent(safeNext(next ?? null))}`
  const message = isOidcFailure(error ?? null)
    ? oidcFailures[error as keyof typeof oidcFailures]
    : null
  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center gap-4 px-4">
      <BrandMark size={48} />
      <h1 className="text-lg font-semibold">Sign in to Pharos</h1>
      {message !== null && (
        <p role="alert" className="text-danger">
          {message}
        </p>
      )}
      <a
        href={href}
        className={`rounded-ui bg-accent px-3 py-[6px] text-center font-semibold text-surface ${tapLink} justify-center`}
      >
        Sign in with your identity provider
      </a>
      <InsecureContextNotice />
    </main>
  )
}

function LoginPage() {
  const { next, error } = Route.useSearch()
  const { session } = Route.useRouteContext()
  return session.authMode === 'oidc' ? (
    <OidcSignIn next={next} error={error} />
  ) : (
    <LocalSignIn next={next} />
  )
}

function LocalSignIn({ next }: { next: string | undefined }) {
  const [hydrated, setHydrated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const outcome = useRef<HTMLParagraphElement>(null)
  useFocusAfterBusy(busy, outcome)
  useEffect(() => setHydrated(true), [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true)
    setError(null)
    try {
      const message = await signIn(String(data.get('username')), String(data.get('password')))
      if (message === null) {
        window.location.assign(safeNext(next ?? null))
      } else {
        setError(message)
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center gap-4 px-4">
      <BrandMark size={48} />
      <h1 className="text-lg font-semibold">Sign in to Pharos</h1>
      <form method="post" onSubmit={submit} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          Username
          <input name="username" autoComplete="username" required className={field} />
        </label>
        <label className="flex flex-col gap-1">
          Password
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            required
            className={field}
          />
        </label>
        {error !== null && (
          <p ref={outcome} tabIndex={-1} role="alert" className="text-danger">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={!hydrated || busy}
          className="rounded-ui bg-accent px-3 py-[6px] font-semibold text-surface disabled:opacity-60"
        >
          Sign in
        </button>
        <InsecureContextNotice />
      </form>
    </main>
  )
}

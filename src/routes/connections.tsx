import { createFileRoute, useRouter } from '@tanstack/react-router'
import { CircleCheck, CircleHelp, CircleX, Database, Pencil, RefreshCw, Trash2 } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useFocusAfterBusy, useOpenedFormFocus } from '../components/dialog/focusReturn'
import { useDialogFocus } from '../components/dialog/useDialogFocus'
import { cardTable, identifier } from '../components/responsive/cardTable'
import {
  type ConnectionForEdit,
  type ConnectionSummary,
  checkSavedConnection,
  type Problem,
  readConnectionForEdit,
  removeConnection,
  saveConnection,
} from '../connections/client'

export const Route = createFileRoute('/connections')({
  component: ConnectionsPage,
})

const field = 'w-full rounded-ui border border-control bg-surface px-[8px] py-[6px] text-ink'
const button = 'rounded-ui border border-line bg-surface px-3 py-[6px] text-ink disabled:opacity-60'
const primary = 'rounded-ui bg-accent px-3 py-[6px] font-semibold text-surface disabled:opacity-60'

const oneUrlNotice =
  'One URL is used for both reads and writes: the app reads with the same credential that can write.'

type Editing =
  | { kind: 'new' }
  | { kind: 'edit'; connection: ConnectionForEdit }
  | { kind: 'delete'; connection: ConnectionSummary }
  | null

function ConnectionsPage() {
  const { connections, session } = Route.useRouteContext()
  const router = useRouter()
  const [hydrated, setHydrated] = useState(false)
  const [editing, setEditing] = useState<Editing>(null)
  const [error, setError] = useState<string | null>(null)
  const [problems, setProblems] = useState<Problem[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const outcome = useRef<HTMLDivElement>(null)
  useFocusAfterBusy(busy, outcome)
  useEffect(() => setHydrated(true), [])
  const list = connections?.connections ?? []

  async function finish(message: string | null, done: string) {
    if (message !== null) {
      setError(message)
      return
    }
    setProblems([])
    setEditing(null)
    setNotice(done)
    await router.invalidate()
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (editing?.kind !== 'new' && editing?.kind !== 'edit') {
      return
    }
    const data = new FormData(event.currentTarget)
    const id = editing.kind === 'edit' ? editing.connection.id : null
    const oneUrl = String(data.get('readUrl')).trim() === ''
    setBusy(true)
    setError(null)
    setProblems([])
    try {
      const refusal = await saveConnection(session.csrfToken, id, {
        name: String(data.get('name')),
        readUrl: String(data.get('readUrl')),
        writeUrl: String(data.get('writeUrl')),
        removeReadUrl: data.get('removeReadUrl') === 'on',
      })
      if (refusal !== null) {
        setProblems(refusal.problems)
      }
      const removed = data.get('removeReadUrl') === 'on'
      const single = editing.kind === 'new' ? oneUrl : removed
      await finish(
        refusal?.message ?? null,
        `Connection saved: the check passed.${single ? ` ${oneUrlNotice}` : ''}`,
      )
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  async function runCheck(connection: ConnectionSummary) {
    setBusy(true)
    setError(null)
    setProblems([])
    try {
      const message = await checkSavedConnection(session.csrfToken, connection.id)
      await finish(message, `Checked "${connection.name}".`)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  async function openEdit(id: string) {
    setError(null)
    setNotice(null)
    const result = await readConnectionForEdit(id)
    if ('error' in result) {
      setError(result.error)
      return
    }
    setEditing({ kind: 'edit', connection: result.connection })
  }

  async function confirmDelete(connection: ConnectionSummary) {
    setBusy(true)
    setError(null)
    try {
      const message = await removeConnection(session.csrfToken, connection.id)
      await finish(message, `Connection "${connection.name}" deleted.`)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="flex flex-col gap-4 p-4">
      <div className="flex items-center justify-between gap-2">
        <h1 className="flex items-center gap-2 text-base font-semibold">
          <Database aria-hidden="true" size={18} /> Connections
        </h1>
        <button
          type="button"
          className={primary}
          disabled={!hydrated || busy}
          onClick={() => {
            setError(null)
            setNotice(null)
            setEditing({ kind: 'new' })
          }}
        >
          Add connection
        </button>
      </div>
      {error !== null && (
        <div ref={outcome} tabIndex={-1} role="alert" className="text-danger">
          <p>{error}</p>
          {problems.length > 0 && (
            <ul className="mt-1 list-disc pl-5">
              {problems.map((problem) => (
                <li key={`${problem.name}:${problem.message}`}>
                  {problem.name}: {problem.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {error === null && notice !== null && (
        <div ref={outcome} tabIndex={-1} role="status">
          {notice}
        </div>
      )}
      <div className="overflow-x-auto rounded-ui border border-line bg-surface">
        <table className={`w-full text-left ${cardTable.table}`}>
          <caption className="sr-only">DBOS database connections</caption>
          <thead className={cardTable.head}>
            <tr className="border-b border-line text-muted">
              <th scope="col" className="p-2">
                Name
              </th>
              <th scope="col" className="p-2">
                Credentials
              </th>
              <th scope="col" className="p-2">
                Check
              </th>
              <th scope="col" className="p-2">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className={cardTable.body}>
            {list.length === 0 && (
              <tr>
                <td colSpan={4} className="p-2 text-muted">
                  No connections yet. Add one to see its workflows.
                </td>
              </tr>
            )}
            {list.map((connection) => (
              <tr
                key={connection.id}
                className={`border-b border-line last:border-b-0 ${cardTable.row}`}
              >
                <th scope="row" className={`p-2 font-semibold ${identifier} ${cardTable.title}`}>
                  {connection.name}
                </th>
                <td className={`p-2 ${cardTable.cell}`} data-label="Credentials">
                  {connection.usesOneUrl
                    ? 'Reads and writes use the same URL'
                    : 'Separate read-only and write URLs'}
                  {connection.encrypted === false && (
                    <p className="mt-1 text-xs font-semibold">
                      This connection is not encrypted. Add sslmode=verify-full to its URL.
                    </p>
                  )}
                </td>
                <td className={`p-2 ${cardTable.cell}`} data-label="Check">
                  <CheckStatus connection={connection} />
                </td>
                <td className="flex flex-wrap gap-2 p-2 max-sm:px-0">
                  <button
                    type="button"
                    className={button}
                    disabled={!hydrated || busy}
                    onClick={() => void runCheck(connection)}
                  >
                    <RefreshCw aria-hidden="true" size={12} className="mr-1 inline" />
                    Check
                    <span className="sr-only"> {connection.name}</span>
                  </button>
                  <button
                    type="button"
                    className={button}
                    disabled={!hydrated || busy}
                    onClick={() => void openEdit(connection.id)}
                  >
                    <Pencil aria-hidden="true" size={12} className="mr-1 inline" />
                    Edit
                    <span className="sr-only"> {connection.name}</span>
                  </button>
                  <button
                    type="button"
                    className={button}
                    disabled={!hydrated || busy}
                    onClick={() => {
                      setError(null)
                      setNotice(null)
                      setEditing({ kind: 'delete', connection })
                    }}
                  >
                    <Trash2 aria-hidden="true" size={12} className="mr-1 inline" />
                    Delete
                    <span className="sr-only"> {connection.name}</span>
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing?.kind === 'delete' && (
        <DeleteConnectionConfirm
          name={editing.connection.name}
          busy={busy}
          onConfirm={() => void confirmDelete(editing.connection)}
          onCancel={() => setEditing(null)}
        />
      )}
      {(editing?.kind === 'new' || editing?.kind === 'edit') && (
        <ConnectionForm
          key={editing.kind === 'edit' ? editing.connection.id : 'new'}
          editing={editing.kind === 'edit' ? editing.connection : null}
          busy={busy}
          onSubmit={submit}
          onCancel={() => setEditing(null)}
        />
      )}
    </section>
  )
}

function DeleteConnectionConfirm({
  name,
  busy,
  onConfirm,
  onCancel,
}: {
  name: string
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const panel = useRef<HTMLDivElement>(null)
  useDialogFocus(panel)
  return (
    <div
      ref={panel}
      tabIndex={-1}
      role="alertdialog"
      aria-label="Confirm delete"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          onCancel()
        }
      }}
      className="rounded-ui border border-line bg-surface p-4"
    >
      <p>
        Delete connection "{name}"? Once the audit log exists, its entries will keep the name this
        connection had.
      </p>
      <div className="mt-3 flex gap-2">
        <button type="button" className={primary} disabled={busy} onClick={onConfirm}>
          Delete connection
        </button>
        <button type="button" className={button} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  )
}

function CheckStatus({ connection }: { connection: ConnectionSummary }) {
  if (connection.status === 'passed') {
    return (
      <span>
        <CircleCheck aria-hidden="true" size={14} className="mr-1 inline" />
        Passed: schema version {connection.schemaVersion}, checked {connection.checkedAt}
      </span>
    )
  }
  if (connection.status === 'failed') {
    return (
      <div>
        <CircleX aria-hidden="true" size={14} className="mr-1 inline" />
        Failed, checked {connection.checkedAt}
        <ul className="list-disc pl-5">
          {connection.failures.map((failure) => (
            <li key={`${failure.name}:${failure.message}`}>{failure.message}</li>
          ))}
        </ul>
      </div>
    )
  }
  return (
    <span>
      <CircleHelp aria-hidden="true" size={14} className="mr-1 inline" />
      Unchecked: use Check to test it
    </span>
  )
}

function ConnectionForm(props: {
  editing: ConnectionForEdit | null
  busy: boolean
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  onCancel: () => void
}) {
  const { editing } = props
  const masked = editing?.keyMismatch === false ? editing : null
  const mismatched = editing?.keyMismatch === true ? editing : null
  const form = useRef<HTMLFormElement>(null)
  const nameField = useRef<HTMLInputElement>(null)
  useOpenedFormFocus(form, nameField)
  return (
    <form
      ref={form}
      method="post"
      onSubmit={props.onSubmit}
      aria-label={editing === null ? 'Add connection' : `Edit ${editing.name}`}
      className="flex max-w-xl flex-col gap-3 rounded-ui border border-line bg-surface p-4"
    >
      <h2 className="font-semibold">
        {editing === null ? 'Add connection' : `Edit ${editing.name}`}
      </h2>
      {mismatched !== null && (
        <p role="alert" className="text-danger">
          The stored strings of this connection cannot be decrypted with the current encryption key.
          Enter {mismatched.usesOneUrl ? 'the write URL' : 'both URLs'} again to encrypt{' '}
          {mismatched.usesOneUrl ? 'it' : 'them'} under the current key. Until then the connection
          cannot be used.
        </p>
      )}
      <label className="flex flex-col gap-1">
        Name
        <input
          ref={nameField}
          name="name"
          required
          defaultValue={editing?.name ?? ''}
          className={field}
        />
      </label>
      <label className="flex flex-col gap-1">
        {mismatched !== null && !mismatched.usesOneUrl
          ? 'Read-only URL'
          : 'Read-only URL (optional)'}
        <input
          name="readUrl"
          type="password"
          autoComplete="off"
          required={mismatched !== null && !mismatched.usesOneUrl}
          placeholder={masked?.readUrlMasked ?? 'postgres://reader:password@host:5432/dbos'}
          className={field}
        />
      </label>
      {masked !== null && (
        <p className="text-muted">
          Stored read-only URL: {masked.readUrlMasked ?? 'none (the write URL is used for reads)'}.
          Leave a field empty to keep what is stored.
        </p>
      )}
      {masked?.readUrlMasked != null && (
        <label className="flex items-center gap-2">
          <input name="removeReadUrl" type="checkbox" />
          Remove the read-only URL
        </label>
      )}
      <label className="flex flex-col gap-1">
        Write URL
        <input
          name="writeUrl"
          type="password"
          autoComplete="off"
          required={editing === null || mismatched !== null}
          placeholder={masked?.writeUrlMasked ?? 'postgres://writer:password@host:5432/dbos'}
          className={field}
        />
      </label>
      {masked !== null && <p className="text-muted">Stored write URL: {masked.writeUrlMasked}.</p>}
      <p className="text-muted">
        If you give only one URL it is used for both reads and writes. Connection strings are
        encrypted when saved and are never shown again.
      </p>
      <p className="text-muted">
        Saving checks the connection first: it must be reachable, at a supported schema version, and
        each URL must hold the privileges it needs. Nothing is written to the database. A connection
        that fails the check is not saved.
      </p>
      <div className="flex gap-2">
        <button type="submit" className={primary} disabled={props.busy}>
          Save connection
        </button>
        <button type="button" className={button} onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}

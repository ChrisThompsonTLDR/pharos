import { createFileRoute, useRouteContext } from '@tanstack/react-router'
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import {
  changeRole,
  createUser,
  deleteUser,
  deleteWarning,
  fetchUsers,
  type ManagedUser,
  resetPassword,
  setDisabled,
} from '../auth/users'
import { useFocusAfterBusy } from '../components/dialog/focusReturn'
import { cardTable } from '../components/responsive/cardTable'
import { TABS } from '../components/shell/tabs'

const tab = TABS.find((candidate) => candidate.to === '/users')
if (!tab) throw new Error('No shell tab is defined for /users')
const { icon: Icon, label } = tab

export const Route = createFileRoute('/users')({ component: UsersPage })

const field = 'rounded-ui border border-control bg-surface px-[8px] py-[6px] text-ink'
const button = 'rounded-ui border border-line px-3 py-[4px] font-semibold disabled:opacity-60'
const roleNames = ['viewer', 'operator', 'admin'] as const

function UsersPage() {
  const { session } = useRouteContext({ from: '__root__' })
  if (session.csrfToken === null) {
    return (
      <section className="p-4">
        <h1 className="text-base font-semibold">Users</h1>
        <p className="mt-2 text-muted" data-testid="users-unavailable">
          User management is not available while authentication is off.
        </p>
      </section>
    )
  }
  return <UsersManager csrfToken={session.csrfToken} />
}

function UsersManager({ csrfToken }: { csrfToken: string }) {
  const [users, setUsers] = useState<ManagedUser[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [resetting, setResetting] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const outcome = useRef<HTMLParagraphElement>(null)
  const controls = useRef(new Map<string, HTMLElement>())
  const nextFocus = useRef<string | null>(null)
  useFocusAfterBusy(busy, outcome)

  const control = (name: string) => (node: HTMLElement | null) => {
    if (node === null) {
      controls.current.delete(name)
    } else {
      controls.current.set(name, node)
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: opening or closing a step in a row is the trigger, the control to focus is in the ref
  useEffect(() => {
    if (nextFocus.current !== null) {
      controls.current.get(nextFocus.current)?.focus()
      nextFocus.current = null
    }
  }, [confirming, resetting])

  function step(set: (id: string | null) => void, id: string | null, focus: string) {
    nextFocus.current = focus
    set(id)
  }

  const reload = useCallback(async () => {
    try {
      setUsers(await fetchUsers(csrfToken))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }, [csrfToken])

  useEffect(() => {
    void reload()
  }, [reload])

  async function run(work: () => Promise<unknown>, done: string) {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await work()
      setNotice(done)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setConfirming(null)
      setResetting(null)
      await reload()
      setBusy(false)
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const username = String(data.get('username'))
    await run(
      () =>
        createUser(csrfToken, {
          username,
          password: String(data.get('password')),
          role: String(data.get('role')),
        }),
      `Created ${username.trim().toLowerCase()}`,
    )
    form.reset()
  }

  return (
    <section className="flex flex-col gap-4 p-4">
      <h1 className="flex items-center gap-2 text-base font-semibold">
        <Icon aria-hidden="true" size={18} /> {label}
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
        aria-label="Create a local user"
        className="flex flex-wrap items-end gap-3 rounded-ui border border-line bg-surface p-3"
      >
        <label className="flex flex-col gap-1">
          New username
          <input name="username" autoComplete="off" required className={field} />
        </label>
        <label className="flex flex-col gap-1">
          Initial password
          <input
            name="password"
            type="password"
            autoComplete="new-password"
            required
            className={field}
          />
        </label>
        <label className="flex flex-col gap-1">
          New user role
          <select name="role" defaultValue="viewer" className={field}>
            {roleNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          disabled={users === null || busy}
          className={`${button} bg-accent text-surface`}
        >
          Create user
        </button>
      </form>
      {users === null ? (
        <p className="text-muted">Loading users</p>
      ) : (
        <table
          className={`w-full rounded-ui border border-line bg-surface text-left ${cardTable.table}`}
        >
          <thead className={cardTable.head}>
            <tr className="border-b border-line">
              <th scope="col" className="p-2">
                Username
              </th>
              <th className="p-2">Role</th>
              <th className="p-2">Source</th>
              <th className="p-2">Status</th>
              <th className="p-2">Actions</th>
            </tr>
          </thead>
          <tbody className={cardTable.body}>
            {users.map((user) => (
              <tr
                key={user.id}
                className={`border-b border-line ${cardTable.row}`}
                data-testid={`user-${user.username}`}
              >
                <th
                  scope="row"
                  className={`p-2 text-left font-mono font-normal ${cardTable.title}`}
                >
                  {user.username}
                </th>
                <td className={`p-2 ${cardTable.cell}`} data-label="Role">
                  <select
                    aria-label={`Role for ${user.username}`}
                    value={user.role}
                    disabled={busy}
                    onChange={(event) =>
                      run(
                        () => changeRole(csrfToken, user.id, event.target.value),
                        `Changed ${user.username} to ${event.target.value}`,
                      )
                    }
                    className={field}
                  >
                    {roleNames.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </td>
                <td className={`p-2 ${cardTable.cell}`} data-label="Source">
                  {user.source === 'oidc' ? 'OIDC' : 'Local'}
                </td>
                <td className={`p-2 ${cardTable.cell}`} data-label="Status">
                  {user.disabled ? 'Disabled' : 'Active'}
                </td>
                <td className="flex flex-wrap gap-2 p-2 max-sm:px-0">
                  <button
                    type="button"
                    disabled={busy}
                    className={button}
                    onClick={() =>
                      run(
                        () => setDisabled(csrfToken, user.id, !user.disabled),
                        `${user.disabled ? 'Enabled' : 'Disabled'} ${user.username}`,
                      )
                    }
                  >
                    {user.disabled ? 'Enable' : 'Disable'}
                    <span className="sr-only"> {user.username}</span>
                  </button>
                  {user.source === 'local' &&
                    (resetting === user.id ? (
                      <form
                        aria-label={`Reset the password of ${user.username}`}
                        className="flex flex-wrap items-center gap-2"
                        onSubmit={(event) => {
                          event.preventDefault()
                          const password = String(new FormData(event.currentTarget).get('password'))
                          void run(
                            () => resetPassword(csrfToken, user.id, password),
                            `Reset the password of ${user.username}; their sessions ended`,
                          )
                        }}
                      >
                        <input
                          ref={control(`password ${user.id}`)}
                          name="password"
                          type="password"
                          aria-label={`New password for ${user.username}`}
                          autoComplete="new-password"
                          required
                          className={field}
                        />
                        <button type="submit" disabled={busy} className={button}>
                          Save password
                        </button>
                        <button
                          type="button"
                          className={button}
                          onClick={() => step(setResetting, null, `reset ${user.id}`)}
                        >
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <button
                        ref={control(`reset ${user.id}`)}
                        type="button"
                        disabled={busy}
                        className={button}
                        onClick={() => step(setResetting, user.id, `password ${user.id}`)}
                      >
                        Reset password
                        <span className="sr-only"> {user.username}</span>
                      </button>
                    ))}
                  {confirming === user.id ? (
                    <>
                      {deleteWarning(user.source) !== null && (
                        <p className="basis-full text-muted" data-testid="delete-oidc-warning">
                          {deleteWarning(user.source)}
                        </p>
                      )}
                      <button
                        ref={control(`confirm ${user.id}`)}
                        type="button"
                        disabled={busy}
                        className={`${button} text-danger`}
                        onClick={() =>
                          run(() => deleteUser(csrfToken, user.id), `Deleted ${user.username}`)
                        }
                      >
                        Confirm delete
                        <span className="sr-only"> {user.username}</span>
                      </button>
                      <button
                        type="button"
                        className={button}
                        onClick={() => step(setConfirming, null, `delete ${user.id}`)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      ref={control(`delete ${user.id}`)}
                      type="button"
                      disabled={busy}
                      className={`${button} text-danger`}
                      onClick={() => step(setConfirming, user.id, `confirm ${user.id}`)}
                    >
                      Delete
                      <span className="sr-only"> {user.username}</span>
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

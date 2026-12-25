import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { LoaderCircle } from 'lucide-react'
import { type FormEvent, useCallback, useState } from 'react'
import {
  type AuditFilterValues,
  fetchAuditPage,
  fetchChainStatus,
  noFilters,
} from '../audit/client'
import { AuditTable } from '../components/audit/AuditTable'
import { ChainLine } from '../components/audit/ChainLine'
import { TABS } from '../components/shell/tabs'

const tab = TABS.find((candidate) => candidate.to === '/audit-log')
if (!tab) throw new Error('No shell tab is defined for /audit-log')
const { icon: Icon, label } = tab

export const Route = createFileRoute('/audit-log')({ component: AuditLogScreen })

const field = 'rounded-ui border border-control bg-surface px-[8px] py-[6px] text-ink'
const button = 'rounded-ui border border-line px-3 py-[4px] font-semibold disabled:opacity-60'

type Draft = { actor: string; actorId: string; action: string; from: string; to: string }
const emptyDraft: Draft = { actor: '', actorId: '', action: '', from: '', to: '' }

function utcStart(local: string): string {
  return local === '' ? '' : `${local}:00.000Z`
}

function utcEndOfMinute(local: string): string {
  return local === '' ? '' : `${local}:59.999Z`
}

function AuditLogScreen() {
  const [draft, setDraft] = useState<Draft>(emptyDraft)
  const [filters, setFilters] = useState<AuditFilterValues>(noFilters)
  const chain = useQuery({
    queryKey: ['audit-chain'],
    queryFn: ({ signal }) => fetchChainStatus(signal),
  })
  const query = useInfiniteQuery({
    queryKey: ['audit-log', filters],
    queryFn: ({ pageParam, signal }) => fetchAuditPage(filters, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  })
  const entries = query.data?.pages.flatMap((page) => page.entries) ?? []

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFilters({
      actor: draft.actor.trim(),
      actorId: draft.actorId.trim(),
      action: draft.action.trim(),
      from: utcStart(draft.from),
      to: utcEndOfMinute(draft.to),
      parent: filters.parent,
    })
  }

  const showDetails = useCallback((parent: string) => {
    setDraft(emptyDraft)
    setFilters({ ...noFilters, parent })
  }, [])

  function clear() {
    setDraft(emptyDraft)
    setFilters(noFilters)
  }

  const set = (name: keyof Draft) => (event: { target: { value: string } }) =>
    setDraft({ ...draft, [name]: event.target.value })

  return (
    <section aria-labelledby="audit-heading" className="flex flex-col gap-3 p-4">
      <h1 id="audit-heading" className="flex items-center gap-2 text-[18px] font-semibold">
        <Icon aria-hidden="true" size={18} /> {label}
      </h1>
      {chain.isSuccess && <ChainLine status={chain.data} />}
      {chain.isError && (
        <p role="alert" className="text-danger">
          {`The chain could not be checked: ${chain.error.message}`}
        </p>
      )}
      <form
        onSubmit={apply}
        aria-label="Filter the audit log"
        className="flex flex-wrap items-end gap-3 rounded-ui border border-line bg-surface p-3"
      >
        <label className="flex flex-col gap-1">
          Actor
          <input value={draft.actor} onChange={set('actor')} autoComplete="off" className={field} />
        </label>
        <label className="flex flex-col gap-1">
          Actor id
          <input
            value={draft.actorId}
            onChange={set('actorId')}
            inputMode="numeric"
            autoComplete="off"
            className={field}
          />
        </label>
        <label className="flex flex-col gap-1">
          Action
          <input
            value={draft.action}
            onChange={set('action')}
            autoComplete="off"
            className={field}
          />
        </label>
        <label className="flex flex-col gap-1">
          From (UTC)
          <input
            type="datetime-local"
            value={draft.from}
            onChange={set('from')}
            className={field}
          />
        </label>
        <label className="flex flex-col gap-1">
          To (UTC)
          <input type="datetime-local" value={draft.to} onChange={set('to')} className={field} />
        </label>
        <button type="submit" className={`${button} bg-accent text-surface`}>
          Apply filters
        </button>
        <button type="button" className={button} onClick={clear}>
          Clear filters
        </button>
      </form>
      {filters.parent !== '' && (
        <p data-parent-filter className="flex items-center gap-2">
          {`Showing the detail entries of summary #${filters.parent}.`}
          <button
            type="button"
            className="text-accent underline"
            onClick={() => setFilters({ ...filters, parent: '' })}
          >
            Show all entries
          </button>
        </p>
      )}
      {query.isPending && (
        <p role="status" data-state="loading" className="flex items-center gap-2 text-muted">
          <LoaderCircle aria-hidden="true" size={14} className="spin" /> Loading the audit log
        </p>
      )}
      {query.isError && (
        <p role="alert" className="rounded-ui border border-danger p-2 text-danger">
          {query.error.message}
        </p>
      )}
      {query.isSuccess && entries.length === 0 && (
        <p data-state="empty" className="rounded-ui border border-line bg-surface p-4 text-muted">
          No audit entries match.
        </p>
      )}
      {entries.length > 0 && <AuditTable entries={entries} onShowDetails={showDetails} />}
      {query.hasNextPage && (
        <button
          type="button"
          disabled={query.isFetchingNextPage}
          className={`${button} self-start`}
          onClick={() => query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? 'Loading' : 'Load the next 100 entries'}
        </button>
      )}
    </section>
  )
}

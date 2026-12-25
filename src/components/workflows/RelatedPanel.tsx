import { Link } from '@tanstack/react-router'
import { FileX, LoaderCircle } from 'lucide-react'
import { memo, type ReactNode } from 'react'
import type { FoundWorkflow, RelatedWorkflow, WorkflowDetail } from '../../server/dbos/read'
import { WorkflowListError } from '../../workflows/client'
import { useReleaseOnLeave } from '../../workflows/releaseOnLeave'
import { useRelatedWorkflows, useWorkflowLineage } from '../../workflows/useRelatedWorkflows'
import { tapLink } from '../responsive/touch'
import { Untrusted } from '../Untrusted'
import { ListError, StaleBanner } from './ListStates'
import { StatusLabel } from './WorkflowCard'

const number = new Intl.NumberFormat('en-US')

const loadMoreButton =
  'mt-3 inline-flex items-center gap-2 rounded-ui border border-line bg-surface px-3 py-[6px] hover:bg-surface-2 disabled:opacity-60'

function createdText(createdAt: number): string {
  return new Date(createdAt).toISOString()
}

const RelatedRow = memo(function RelatedRow({
  workflow,
  note,
}: {
  workflow: RelatedWorkflow
  note?: string
}) {
  if (!workflow.found) {
    return (
      <li
        data-related-row={workflow.id}
        data-related-missing
        className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-line py-1"
      >
        <span className="break-all font-mono">
          <Untrusted text={workflow.id} />
        </span>
        <span className="inline-flex items-center gap-[4px] text-muted">
          <FileX aria-hidden="true" size={14} /> no longer exists
        </span>
        {note !== undefined && <span className="text-muted">{note}</span>}
      </li>
    )
  }
  return (
    <li
      data-related-row={workflow.id}
      className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-line py-1"
    >
      <StatusLabel status={workflow.status} />
      <span className="min-w-0 break-words">
        <Untrusted text={workflow.name} />
      </span>
      <Link
        to="/workflows"
        search={(previous) => ({ ...previous, workflow: workflow.id })}
        aria-label={`${workflow.name}, ${workflow.id}`}
        className={`break-all font-mono text-accent underline ${tapLink}`}
      >
        <Untrusted text={workflow.id} />
      </Link>
      <span className="font-mono text-[12px] text-muted">{createdText(workflow.createdAt)}</span>
      {note !== undefined && <span className="text-muted">{note}</span>}
    </li>
  )
})

function Section({ name, title, children }: { name: string; title: string; children: ReactNode }) {
  return (
    <section data-related-section={name} aria-label={title} className="mb-4">
      <h3 className="mb-1 text-[13px] font-semibold">{title}</h3>
      {children}
    </section>
  )
}

function Loading({ what }: { what: string }) {
  return (
    <p role="status" className="flex items-center gap-2 text-muted">
      <LoaderCircle aria-hidden="true" size={14} className="spin" /> Loading {what}
    </p>
  )
}

function failureOf(error: Error | null): WorkflowListError | null {
  if (error === null) {
    return null
  }
  if (!(error instanceof WorkflowListError)) {
    throw error
  }
  return error
}

function levelNote(position: number, direct: string): string {
  return position === 0 ? direct : `${position + 1} levels up`
}

function Chain({
  name,
  title,
  entries,
  truncated,
  empty,
  direct,
}: {
  name: string
  title: string
  entries: readonly RelatedWorkflow[]
  truncated: boolean
  empty: string
  direct: string
}) {
  return (
    <Section name={name} title={title}>
      {entries.length === 0 ? (
        <p data-related-empty className="text-muted">
          {empty}
        </p>
      ) : (
        <ol aria-label={title}>
          {entries.map((entry, position) => (
            <RelatedRow key={entry.id} workflow={entry} note={levelNote(position, direct)} />
          ))}
        </ol>
      )}
      {truncated && (
        <p data-related-truncated className="mt-1 text-[12px] text-muted">
          The chain is longer than shown; only the nearest {number.format(entries.length)} are
          listed.
        </p>
      )}
    </Section>
  )
}

function Rows({ workflows }: { workflows: readonly FoundWorkflow[] }) {
  const mounted = useReleaseOnLeave(workflows.length)
  return (
    <ol>
      {workflows.slice(0, mounted).map((workflow) => (
        <RelatedRow key={workflow.id} workflow={workflow} />
      ))}
    </ol>
  )
}

function Paged({
  connectionId,
  workflow,
  section,
  name,
  title,
  empty,
  unit,
}: {
  connectionId: string | null
  workflow: WorkflowDetail
  section: 'children' | 'forks'
  name: string
  title: string
  empty: string
  unit: { one: string; many: string }
}) {
  const { query, loadMore, retry } = useRelatedWorkflows(
    connectionId,
    workflow.id,
    workflow.status,
    section,
  )
  const failure = failureOf(query.error)
  const pages = query.data?.pages
  const first = pages?.[0]
  if (first === undefined) {
    return (
      <Section name={name} title={title}>
        {failure === null ? (
          <Loading what={title.toLowerCase()} />
        ) : (
          <ListError error={failure} onRetry={() => void retry()} />
        )}
      </Section>
    )
  }
  const workflows = pages?.flatMap((page) => page.workflows) ?? []
  if (first.total === null) {
    throw new Error(`the first page of the ${section} has no total`)
  }
  const total =
    [...(pages ?? [])].reverse().find((page) => page.total !== null)?.total ?? first.total
  return (
    <Section name={name} title={title}>
      {query.isRefetchError && failure !== null && (
        <StaleBanner
          error={failure}
          updatedAt={query.dataUpdatedAt}
          onRetry={() => void retry()}
          what="related workflows"
        />
      )}
      {workflows.length === 0 ? (
        <p data-related-empty className="text-muted">
          {empty}
        </p>
      ) : (
        <>
          <p
            data-related-shown={workflows.length}
            data-related-total={total}
            className="mb-1 text-[12px] text-muted"
          >
            Showing <span className="font-mono text-ink">{number.format(workflows.length)}</span> of{' '}
            <span className="font-mono text-ink">{number.format(total)}</span>{' '}
            {total === 1 ? unit.one : unit.many}
          </p>
          <Rows workflows={workflows} />
        </>
      )}
      {query.isFetchNextPageError && failure !== null && (
        <ListError error={failure} onRetry={() => void loadMore()} />
      )}
      {query.hasNextPage && (
        <button
          type="button"
          disabled={query.isFetchingNextPage}
          onClick={() => void loadMore()}
          className={loadMoreButton}
        >
          {query.isFetchingNextPage && (
            <LoaderCircle aria-hidden="true" size={14} className="spin" />
          )}
          Load more {unit.many}
        </button>
      )}
    </Section>
  )
}

export function RelatedPanel({
  connectionId,
  workflow,
}: {
  connectionId: string | null
  workflow: WorkflowDetail
}) {
  const lineage = useWorkflowLineage(connectionId, workflow.id)
  const failure = failureOf(lineage.query.error)
  const data = lineage.query.data
  const retry = () => void lineage.retry()
  const stale = lineage.query.isRefetchError && failure !== null
  const staleBanner = stale && (
    <StaleBanner
      error={failure}
      updatedAt={lineage.query.dataUpdatedAt}
      onRetry={retry}
      what="related workflows"
    />
  )
  return (
    <div data-related-panel>
      {data === undefined ? (
        <Section name="lineage" title="Parent workflow and forked from">
          {failure === null ? (
            <Loading what="parent workflow and forked from" />
          ) : (
            <ListError error={failure} onRetry={retry} />
          )}
        </Section>
      ) : (
        <>
          {staleBanner}
          <Chain
            name="parent"
            title="Parent workflow"
            entries={data.parents}
            truncated={data.parentsTruncated}
            empty="This workflow was not started by another workflow."
            direct="parent"
          />
        </>
      )}
      <Paged
        connectionId={connectionId}
        workflow={workflow}
        section="children"
        name="children"
        title="Child workflows"
        empty="No workflow records this one as its parent."
        unit={{ one: 'child workflow', many: 'child workflows' }}
      />
      {data !== undefined && (
        <Chain
          name="fork-source"
          title="Forked from"
          entries={data.forkSources}
          truncated={data.forkSourcesTruncated}
          empty="This workflow was not forked from another workflow."
          direct="source"
        />
      )}
      <Paged
        connectionId={connectionId}
        workflow={workflow}
        section="forks"
        name="forks"
        title="Direct forks"
        empty="No workflow has been forked directly from this one."
        unit={{ one: 'fork', many: 'forks' }}
      />
    </div>
  )
}

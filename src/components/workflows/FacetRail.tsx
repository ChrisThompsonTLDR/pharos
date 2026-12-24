import { Hourglass, ListFilter, ServerCrash } from 'lucide-react'
import {
  type FilterField,
  type FilterValue,
  facetExpandedLimit,
  facetTopLimit,
  railFields,
  scanBoundWords,
  valueLabel,
  type WorkflowFilters,
} from '../../server/dbos/filters'
import type { FacetValue } from '../../server/dbos/read'
import type { FacetOutcome, RailField } from '../../server/workflows/facets'
import { formatTotal } from '../../workflows/format'
import { STATUS_META, type WorkflowStatus } from '../status/statuses'
import { StatusLabel } from './WorkflowCard'

const titles: Record<RailField, string> = {
  status: 'Status',
  queue: 'Queue',
  name: 'Workflow name',
  applicationVersion: 'Application version',
  executor: 'Executor',
  user: 'User',
}

export type FacetRailProps = {
  facets: Record<RailField, FacetOutcome> | null
  filters: WorkflowFilters
  expanded: readonly FilterField[]
  onToggle: (field: FilterField, value: FilterValue) => void
  onExpand: (field: FilterField) => void
  onCollapse: (field: FilterField) => void
  failure?: string | null
  onRetry?: () => void
  updating?: boolean
  total?: { count: number; capped: boolean } | null
  searching?: boolean
}

function withChosen(values: FacetValue[], chosen: readonly FilterValue[]): FacetValue[] {
  const seen = new Set(values.map((v) => v.value))
  const missing = chosen.filter((value) => !seen.has(value))
  return [...values, ...missing.map((value) => ({ value, count: 0, capped: false }))]
}

const keyOf = (value: FilterValue) => (value === null ? 'null' : `text:${value}`)

function Value({
  field,
  entry,
  checked,
  counted,
  onToggle,
}: {
  field: FilterField
  entry: FacetValue
  checked: boolean
  counted: boolean
  onToggle: () => void
}) {
  const text = valueLabel(entry.value)
  const label =
    field === 'status' && entry.value !== null && Object.hasOwn(STATUS_META, entry.value)
      ? STATUS_META[entry.value as WorkflowStatus].label
      : text
  const count = counted ? formatTotal(entry) : null
  const words = entry.count === 1 && !entry.capped ? '1 workflow' : `${count} workflows`
  return (
    <li>
      <label
        data-facet-value={entry.value ?? undefined}
        data-facet-null={entry.value === null ? 'true' : undefined}
        data-count={count ?? undefined}
        className="flex min-h-[24px] cursor-pointer items-center gap-2 rounded-ui px-[6px] py-[3px] hover:bg-surface-2 max-lg:min-h-[32px]"
      >
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          aria-label={count === null ? label : `${label}, ${words}`}
          className="size-[16px] shrink-0"
        />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {field === 'status' && entry.value !== null && entry.value !== '' ? (
            <StatusLabel status={entry.value} />
          ) : (
            label
          )}
        </span>
        {count !== null && (
          <span className="shrink-0 text-right font-mono text-[12px] text-muted">{count}</span>
        )}
      </label>
    </li>
  )
}

function FacetFailed({ outcome }: { outcome: Extract<FacetOutcome, { state: 'failed' }> }) {
  const Icon = outcome.error === 'query_timeout' ? Hourglass : ServerCrash
  return (
    <div role="alert" data-facet-failed={outcome.error} className="text-danger">
      <p className="flex items-start gap-[6px] font-semibold">
        <Icon aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
        {outcome.error === 'query_timeout'
          ? 'These counts took too long.'
          : 'These counts could not be read.'}
      </p>
      <p className="mt-1 text-ink">
        {outcome.message}
        {outcome.error === 'query_timeout' ? ' Choose a narrower time range.' : ''}
      </p>
    </div>
  )
}

type Sample = Extract<FacetOutcome, { state: 'ok' }>

function SampleNote({ sample, missed, total }: { sample: Sample; missed: boolean; total: string }) {
  const newest = scanBoundWords({ workflows: sample.scanRows, since: sample.scanSince })
  return (
    <p data-facet-approximate={missed ? 'missed' : 'rail'} className="mb-3 text-muted">
      {missed
        ? `Counts are approximate: only the ${newest} were counted, and ${sample.matched.toLocaleString('en-US')} of them match the filters and the search while the list has ${total}. Older matches are not counted. Choose a narrower time range for exact counts.`
        : `Counts are approximate: only the ${newest} were counted. Choose a narrower time range for exact counts.`}
    </p>
  )
}

export function FacetRail(props: FacetRailProps) {
  const sample = railFields
    .map((field) => props.facets?.[field])
    .find((outcome): outcome is Sample => outcome?.state === 'ok' && outcome.approximate)
  const narrowing =
    props.searching === true || Object.values(props.filters).some((chosen) => chosen.length > 0)
  const total = props.total ?? null
  const missed = sample !== undefined && narrowing && total !== null && sample.matched < total.count
  return (
    <aside
      aria-label="Filters"
      data-pane="facets"
      className="rounded-ui border border-control bg-surface p-3"
    >
      <h2 className="mb-2 flex items-center gap-2 text-[13px] font-semibold">
        <ListFilter aria-hidden="true" size={14} /> Filters
      </h2>
      {props.facets === null && props.failure != null && (
        <p role="alert" data-state="facets-failed" className="text-danger">
          The counts could not be loaded. {props.failure}{' '}
          {props.onRetry !== undefined && (
            <button type="button" onClick={props.onRetry} className="text-accent underline">
              Try again
            </button>
          )}
        </p>
      )}
      {props.facets !== null && props.failure == null && props.updating === true && (
        <p role="status" data-state="facets-updating" className="text-muted">
          Updating the counts for the new choice.
        </p>
      )}
      {props.facets !== null && props.failure != null && (
        <p role="alert" data-state="facets-stale" className="text-danger">
          These counts are from the last successful read and may be out of date. The refresh failed:{' '}
          {props.failure}{' '}
          {props.onRetry !== undefined && (
            <button type="button" onClick={props.onRetry} className="text-accent underline">
              Try again
            </button>
          )}
        </p>
      )}
      {props.facets === null && props.failure == null && (
        <p role="status" data-state="facets-loading" className="text-muted">
          Counts appear when they have loaded.
        </p>
      )}
      {sample !== undefined && (
        <SampleNote
          sample={sample}
          missed={missed}
          total={total === null ? '' : formatTotal(total)}
        />
      )}
      {props.facets !== null && (
        <div className="grid gap-4">
          {railFields.map((field) => {
            const outcome = props.facets?.[field]
            if (outcome === undefined) {
              throw new Error(`the facet ${field} is missing from the response`)
            }
            const chosen = props.filters[field] ?? []
            const ok = outcome.state === 'ok'
            const counted = ok ? outcome.values : []
            const values = withChosen(counted, chosen)
            const expanded = props.expanded.includes(field)
            return (
              <section key={field} data-facet={field} aria-labelledby={`facet-${field}`}>
                <h3 id={`facet-${field}`} className="mb-1 text-[12px] font-semibold text-muted">
                  {titles[field]}
                </h3>
                {!ok && <FacetFailed outcome={outcome} />}
                {ok && values.length === 0 && (
                  <p className="text-muted">
                    {outcome.approximate
                      ? 'No values among the counted workflows.'
                      : 'No values in this range.'}
                  </p>
                )}
                <ul className="grid gap-px">
                  {values.map((entry) => (
                    <Value
                      key={keyOf(entry.value)}
                      field={field}
                      entry={entry}
                      checked={chosen.includes(entry.value)}
                      counted={
                        ok && (!outcome.approximate || counted.some((v) => v.value === entry.value))
                      }
                      onToggle={() => props.onToggle(field, entry.value)}
                    />
                  ))}
                </ul>
                {ok && outcome.more && !expanded && (
                  <button
                    type="button"
                    data-facet-more={field}
                    onClick={() => props.onExpand(field)}
                    className="mt-1 px-[6px] text-accent underline"
                  >
                    Show more
                  </button>
                )}
                {ok && expanded && outcome.more && (
                  <p data-facet-limit={field} className="mt-1 px-[6px] text-muted">
                    Showing the {facetExpandedLimit} values with the most workflows.
                  </p>
                )}
                {ok && expanded && values.length > facetTopLimit && (
                  <button
                    type="button"
                    data-facet-fewer={field}
                    onClick={() => props.onCollapse(field)}
                    className="mt-1 px-[6px] text-accent underline"
                  >
                    Show fewer
                  </button>
                )}
              </section>
            )
          })}
        </div>
      )}
    </aside>
  )
}

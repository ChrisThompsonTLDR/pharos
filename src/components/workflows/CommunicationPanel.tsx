import { CircleCheck, CircleDashed, LoaderCircle, Lock } from 'lucide-react'
import { memo, type ReactNode, useState } from 'react'
import type { PayloadPart } from '../../server/dbos/payload'
import type {
  CommunicationPage,
  EventEntry,
  HistoryEntry,
  NotificationEntry,
  StreamEntry,
  StreamValueEntry,
  ValueTarget,
  WorkflowDetail,
} from '../../server/dbos/read'
import { escapeInvisible } from '../../untrusted/escapeInvisible'
import { WorkflowListError } from '../../workflows/client'
import {
  type CommunicationFirst,
  fetchMoreEvents,
  fetchMoreHistory,
  fetchMoreNotifications,
  fetchMoreStreams,
  fetchStreamValues,
} from '../../workflows/communicationClient'
import { formatBytes, formatCount, formatTimestamp } from '../../workflows/format'
import { useReleaseOnLeave } from '../../workflows/releaseOnLeave'
import {
  type PagedItems,
  useCommunicationValue,
  usePagedItems,
  useStreamValues,
  useWorkflowCommunication,
} from '../../workflows/useWorkflowCommunication'
import { Untrusted } from '../Untrusted'
import { ListError, StaleBanner } from './ListStates'
import { PayloadSection } from './PayloadSection'

const loadMoreButton =
  'mt-2 inline-flex items-center gap-2 rounded-ui border border-line bg-surface px-3 py-[6px] hover:bg-surface-2 disabled:opacity-60'

type Limits = { inlineLimitBytes: number; loadLimitBytes: number }

type Scope = { connectionId: string | null; workflowId: string; limits: Limits }

function asListError(error: Error): WorkflowListError {
  if (error instanceof WorkflowListError) {
    return error
  }
  throw error
}

export function ValueBlock({
  scope,
  target,
  title,
  part,
}: {
  scope: Scope
  target: ValueTarget
  title: string
  part: PayloadPart
}) {
  const [requested, setRequested] = useState(false)
  const body = useCommunicationValue(scope.connectionId, scope.workflowId, target, requested)
  if (body.error !== null) {
    return (
      <div data-communication-value-error>
        <h4 className="font-semibold">{title}</h4>
        <ListError error={asListError(body.error)} onRetry={() => void body.refetch()} />
      </div>
    )
  }
  return (
    <PayloadSection
      side="communication"
      title={title}
      part={body.data?.value ?? part}
      emptyWords="No value is stored."
      noun="value"
      level={4}
      load={{
        state: requested ? 'loading' : 'idle',
        limitBytes: scope.limits.loadLimitBytes,
        inlineLimitBytes: scope.limits.inlineLimitBytes,
        onLoad: () => setRequested(true),
      }}
    />
  )
}

function Section({
  id,
  title,
  total,
  shown,
  noun,
  emptyWords,
  paging,
  children,
}: {
  id: string
  title: string
  total: number
  shown: number
  noun: string
  emptyWords: string
  paging: Pick<PagedItems<unknown>, 'more' | 'loading' | 'error' | 'loadMore'>
  children: ReactNode
}) {
  return (
    <section
      data-communication-section={id}
      aria-label={title}
      className="mt-4 border-t border-line pt-3 first:mt-0 first:border-t-0 first:pt-0"
    >
      <h3 className="font-semibold">
        {title}{' '}
        <span data-communication-total={total} className="font-normal text-muted">
          ({formatCount(total)})
        </span>
      </h3>
      {total === 0 ? (
        <p data-communication-empty className="mt-1 text-muted">
          {emptyWords}
        </p>
      ) : (
        <>
          <p
            data-communication-shown={shown}
            data-communication-of={total}
            className="mt-1 text-[12px] text-muted"
          >
            Showing <span className="font-mono text-ink">{formatCount(shown)}</span> of{' '}
            <span className="font-mono text-ink">{formatCount(total)}</span> {noun}
          </p>
          {children}
          {paging.error !== null && <ListError error={paging.error} onRetry={paging.loadMore} />}
          {paging.more && (
            <button
              type="button"
              data-communication-more={id}
              disabled={paging.loading}
              onClick={paging.loadMore}
              className={loadMoreButton}
            >
              {paging.loading && <LoaderCircle aria-hidden="true" size={14} className="spin" />}
              Load more {noun}
            </button>
          )}
        </>
      )}
    </section>
  )
}

function Items({ children }: { children: ReactNode }) {
  return <ul className="mt-2 grid gap-3">{children}</ul>
}

// Releasing the list on leave re-renders it once per frame, so an item whose event did not change must be skipped.
export const EventItem = memo(function EventItem({
  scope,
  event,
}: {
  scope: Scope
  event: EventEntry
}) {
  return (
    <li data-communication-item="event" data-key={event.key}>
      <ValueBlock
        scope={scope}
        target={{ kind: 'event', key: event.key }}
        title={escapeInvisible(event.key)}
        part={event.value}
      />
    </li>
  )
})

function EventsSection({
  scope,
  base,
  total,
}: {
  scope: Scope
  base: CommunicationPage<EventEntry, string>
  total: number
}) {
  const paging = usePagedItems(base, (after) => fetchMoreEvents(scope.workflowId, after), {
    positionOf: (event) => event.key,
    total,
  })
  const mounted = useReleaseOnLeave(paging.items.length)
  return (
    <Section
      id="events"
      title="Events"
      total={total}
      shown={paging.items.length}
      noun={total === 1 ? 'event' : 'events'}
      emptyWords="This workflow has set no events."
      paging={paging}
    >
      <Items>
        {paging.items.slice(0, mounted).map((event) => (
          <EventItem key={event.key} scope={scope} event={event} />
        ))}
      </Items>
    </Section>
  )
}

function HistorySection({
  scope,
  base,
  total,
}: {
  scope: Scope
  base: CommunicationPage<HistoryEntry, { step: number; key: string }>
  total: number
}) {
  const paging = usePagedItems(base, (after) => fetchMoreHistory(scope.workflowId, after), {
    positionOf: (entry) => ({ step: entry.step, key: entry.key }),
    total,
  })
  return (
    <Section
      id="history"
      title="Event history"
      total={total}
      shown={paging.items.length}
      noun={total === 1 ? 'change' : 'changes'}
      emptyWords="This workflow has no event history."
      paging={paging}
    >
      <Items>
        {paging.items.map((entry) => (
          <li
            key={`${entry.step}:${entry.key}`}
            data-communication-item="history"
            data-step={entry.step}
            data-key={entry.key}
          >
            <ValueBlock
              scope={scope}
              target={{ kind: 'history', step: entry.step, key: entry.key }}
              title={`${escapeInvisible(entry.key)} at step ${entry.step}`}
              part={entry.value}
            />
          </li>
        ))}
      </Items>
    </Section>
  )
}

function StreamValues({ scope, stream }: { scope: Scope; stream: StreamEntry }) {
  const first = useStreamValues(scope.connectionId, scope.workflowId, stream.key, stream.values)
  if (first.error !== null) {
    return <ListError error={asListError(first.error)} onRetry={() => void first.refetch()} />
  }
  if (first.data === undefined) {
    return (
      <p role="status" className="mt-2 flex items-center gap-2 text-muted">
        <LoaderCircle aria-hidden="true" size={14} className="spin" /> Loading values
      </p>
    )
  }
  return <StreamValuePages scope={scope} stream={stream} base={first.data} />
}

export function StreamValuePages({
  scope,
  stream,
  base,
}: {
  scope: Scope
  stream: StreamEntry
  base: CommunicationPage<StreamValueEntry, number>
}) {
  const paging = usePagedItems(
    base,
    (after) => fetchStreamValues(scope.workflowId, stream.key, after),
    {
      positionOf: (entry) => entry.offset,
      total: stream.values,
      countOf: (entries) => entries.filter((entry) => !entry.closing).length,
    },
  )
  const shown = paging.items.filter((entry) => !entry.closing).length
  return (
    <div data-communication-stream-values={stream.key} className="mt-2">
      <p
        data-communication-shown={shown}
        data-communication-of={stream.values}
        className="text-[12px] text-muted"
      >
        Showing <span className="font-mono text-ink">{formatCount(shown)}</span> of{' '}
        <span className="font-mono text-ink">{formatCount(stream.values)}</span>{' '}
        {stream.values === 1 ? 'value' : 'values'}
      </p>
      <Items>
        {paging.items.map((entry) =>
          entry.closing ? (
            <li
              key={entry.offset}
              data-communication-item="stream-closed"
              data-offset={entry.offset}
              className="flex items-center gap-2 text-muted"
            >
              <Lock aria-hidden="true" size={14} />{' '}
              {`Stream closed (marker at offset ${entry.offset})`}
            </li>
          ) : (
            <li
              key={entry.offset}
              data-communication-item="stream-value"
              data-offset={entry.offset}
            >
              <ValueBlock
                scope={scope}
                target={{ kind: 'stream', key: stream.key, offset: entry.offset }}
                title={`Value ${entry.offset}`}
                part={entry.value}
              />
            </li>
          ),
        )}
      </Items>
      {paging.error !== null && <ListError error={paging.error} onRetry={paging.loadMore} />}
      {paging.more && (
        <button
          type="button"
          data-communication-more="stream-values"
          disabled={paging.loading}
          onClick={paging.loadMore}
          className={loadMoreButton}
        >
          {paging.loading && <LoaderCircle aria-hidden="true" size={14} className="spin" />}
          Load more values
        </button>
      )}
    </div>
  )
}

function StreamRow({ scope, stream }: { scope: Scope; stream: StreamEntry }) {
  const [open, setOpen] = useState(false)
  return (
    <li data-communication-item="stream" data-key={stream.key}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-semibold">
          <Untrusted text={stream.key} />
        </span>
        <span data-stream-values={stream.values} className="text-muted">
          {`${formatCount(stream.values)} ${stream.values === 1 ? 'value' : 'values'}${stream.closed ? ', closed' : ''}`}
        </span>
        <button
          type="button"
          data-communication-stream-toggle={stream.key}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="rounded-ui border border-line bg-surface px-[8px] py-[2px] hover:bg-surface-2"
        >
          {open ? 'Hide values' : 'Show values'}
        </button>
      </div>
      {open && <StreamValues scope={scope} stream={stream} />}
    </li>
  )
}

function StreamsSection({
  scope,
  base,
  total,
}: {
  scope: Scope
  base: CommunicationPage<StreamEntry, string>
  total: number
}) {
  const paging = usePagedItems(base, (after) => fetchMoreStreams(scope.workflowId, after), {
    positionOf: (stream) => stream.key,
    total,
  })
  return (
    <Section
      id="streams"
      title="Streams"
      total={total}
      shown={paging.items.length}
      noun={total === 1 ? 'stream' : 'streams'}
      emptyWords="This workflow has written no streams."
      paging={paging}
    >
      <Items>
        {paging.items.map((stream) => (
          <StreamRow key={stream.key} scope={scope} stream={stream} />
        ))}
      </Items>
    </Section>
  )
}

function Consumed({ consumed, step }: { consumed: boolean; step: number | null }) {
  const Icon = consumed ? CircleCheck : CircleDashed
  return (
    <span data-consumed={consumed} className="inline-flex items-center gap-1">
      <Icon aria-hidden="true" size={14} /> {consumed ? 'consumed' : 'not consumed'}
      {consumed && step !== null ? ` by step ${step}` : ''}
    </span>
  )
}

export function NotificationHeader({ entry }: { entry: NotificationEntry }) {
  return (
    <p className="flex flex-wrap items-center gap-x-3 text-[12px] text-muted">
      <span data-notification-topic>
        {entry.topic === null ? (
          'no topic'
        ) : (
          <>
            Topic:{' '}
            <span className="font-mono text-ink">
              <Untrusted text={entry.topic} />
            </span>
          </>
        )}
      </span>
      <Consumed consumed={entry.consumed} step={entry.consumedByStep} />
      <time data-notification-time dateTime={new Date(entry.createdAt).toISOString()}>
        {formatTimestamp(entry.createdAt)}
      </time>
    </p>
  )
}

function NotificationsSection({
  scope,
  base,
  total,
}: {
  scope: Scope
  base: CommunicationPage<NotificationEntry, { createdAt: number; id: string }>
  total: number
}) {
  const paging = usePagedItems(base, (after) => fetchMoreNotifications(scope.workflowId, after), {
    positionOf: (entry) => ({ createdAt: entry.createdAt, id: entry.id }),
    total,
  })
  return (
    <Section
      id="notifications"
      title="Notifications"
      total={total}
      shown={paging.items.length}
      noun={total === 1 ? 'notification' : 'notifications'}
      emptyWords="No notifications were sent to this workflow."
      paging={paging}
    >
      <Items>
        {paging.items.map((entry) => (
          <li key={entry.id} data-communication-item="notification" data-message={entry.id}>
            <NotificationHeader entry={entry} />
            <ValueBlock
              scope={scope}
              target={{ kind: 'notification', id: entry.id }}
              title="Message"
              part={entry.message}
            />
          </li>
        ))}
      </Items>
    </Section>
  )
}

export function CommunicationSections({
  scope,
  data,
}: {
  scope: Scope
  data: CommunicationFirst['communication']
}) {
  return (
    <>
      <EventsSection scope={scope} base={data.events} total={data.totals.events} />
      {(data.totals.events > 0 || data.totals.history > 0) && (
        <HistorySection scope={scope} base={data.history} total={data.totals.history} />
      )}
      <StreamsSection scope={scope} base={data.streams} total={data.totals.streams} />
      <NotificationsSection
        scope={scope}
        base={data.notifications}
        total={data.totals.notifications}
      />
    </>
  )
}

export function CommunicationPanel({
  connectionId,
  workflow,
}: {
  connectionId: string | null
  workflow: WorkflowDetail
}) {
  const query = useWorkflowCommunication(connectionId, workflow.id, workflow.status)
  const failure = query.error === null ? null : asListError(query.error)
  if (query.data === undefined) {
    if (failure !== null) {
      return <ListError error={failure} onRetry={() => void query.refetch()} />
    }
    return (
      <p role="status" className="flex items-center gap-2 text-muted">
        <LoaderCircle aria-hidden="true" size={14} className="spin" /> Loading events and streams
      </p>
    )
  }
  const scope: Scope = {
    connectionId,
    workflowId: workflow.id,
    limits: {
      inlineLimitBytes: query.data.inlineLimitBytes,
      loadLimitBytes: query.data.loadLimitBytes,
    },
  }
  return (
    <div data-slot="communication" data-stale={query.isRefetchError}>
      {query.isRefetchError && failure !== null && (
        <StaleBanner
          error={failure}
          updatedAt={query.dataUpdatedAt}
          onRetry={() => void query.refetch()}
          what="detail"
        />
      )}
      <p className="mb-3 text-[12px] text-muted">
        Values larger than {formatBytes(query.data.inlineLimitBytes)} load only when you ask. Python
        pickles are never decoded.
      </p>
      <CommunicationSections scope={scope} data={query.data.communication} />
    </div>
  )
}

import { type KeyboardEvent, useRef, useState } from 'react'
import type { WorkflowDetail } from '../../server/dbos/read'
import { CommunicationPanel } from './CommunicationPanel'
import { PayloadPanel } from './PayloadPanel'
import { RelatedPanel } from './RelatedPanel'
import { StepsPanel } from './StepsPanel'

const tabs = [
  { id: 'timeline', shown: 'Timeline', full: null },
  { id: 'steps', shown: 'Steps', full: null },
  { id: 'payload', shown: 'I/O', full: 'Input / Output' },
  { id: 'events', shown: 'Events', full: 'Events and streams' },
  { id: 'related', shown: 'Related', full: null },
] as const

type TabId = (typeof tabs)[number]['id']

const interactive = new Set<TabId>(['timeline', 'steps', 'payload', 'events', 'related'])

export function DetailTabs({
  connectionId,
  workflow,
  asOfMs,
}: {
  connectionId: string | null
  workflow: WorkflowDetail
  asOfMs: number
}) {
  const [active, setActive] = useState<TabId>('timeline')
  const buttons = useRef(new Map<TabId, HTMLButtonElement>())
  const enabledTabs = tabs.filter((tab) => interactive.has(tab.id))

  const move = (event: KeyboardEvent, from: TabId) => {
    const position = enabledTabs.findIndex((tab) => tab.id === from)
    let target: (typeof enabledTabs)[number] | undefined
    if (event.key === 'ArrowRight') {
      target = enabledTabs[(position + 1) % enabledTabs.length]
    } else if (event.key === 'ArrowLeft') {
      target = enabledTabs[(position - 1 + enabledTabs.length) % enabledTabs.length]
    } else if (event.key === 'Home') {
      target = enabledTabs[0]
    } else if (event.key === 'End') {
      target = enabledTabs.at(-1)
    }
    if (target === undefined) {
      return
    }
    event.preventDefault()
    setActive(target.id)
    buttons.current.get(target.id)?.focus()
  }

  return (
    <div className="mt-3">
      <div
        role="tablist"
        aria-label="Workflow detail"
        className="flex gap-0 overflow-x-auto whitespace-nowrap border-b border-line"
      >
        {tabs.map((tab) => {
          const enabled = interactive.has(tab.id)
          const selected = tab.id === active
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`detail-tab-${tab.id}`}
              ref={(node) => {
                if (node === null) {
                  buttons.current.delete(tab.id)
                } else {
                  buttons.current.set(tab.id, node)
                }
              }}
              tabIndex={selected ? 0 : -1}
              onKeyDown={(event) => move(event, tab.id)}
              aria-selected={selected}
              aria-controls={selected ? 'detail-tab-panel' : undefined}
              aria-disabled={enabled ? undefined : true}
              disabled={!enabled}
              onClick={() => setActive(tab.id)}
              className={`shrink-0 max-lg:min-w-[44px] rounded-t-ui px-[8px] py-[6px] text-[13px] ${
                selected
                  ? 'border-b-2 border-accent font-semibold text-ink'
                  : enabled
                    ? 'text-muted hover:bg-surface-2'
                    : 'text-muted opacity-70'
              }`}
            >
              {tab.full === null ? (
                tab.shown
              ) : (
                <>
                  <span aria-hidden="true">{tab.shown}</span>
                  <span className="sr-only">{tab.full}</span>
                </>
              )}
            </button>
          )
        })}
      </div>
      <div
        role="tabpanel"
        id="detail-tab-panel"
        aria-labelledby={`detail-tab-${active}`}
        data-slot="tab-panel"
        className="min-h-[96px] px-1 py-3 text-[13px]"
      >
        {active === 'payload' ? (
          <PayloadPanel connectionId={connectionId} workflow={workflow} />
        ) : active === 'events' ? (
          <CommunicationPanel connectionId={connectionId} workflow={workflow} />
        ) : active === 'related' ? (
          <RelatedPanel connectionId={connectionId} workflow={workflow} />
        ) : (
          <StepsPanel
            connectionId={connectionId}
            workflow={workflow}
            asOfMs={asOfMs}
            view={active === 'steps' ? 'steps' : 'timeline'}
          />
        )}
      </div>
    </div>
  )
}

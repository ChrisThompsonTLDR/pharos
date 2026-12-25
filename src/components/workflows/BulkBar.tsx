import { Ban, Play, Trash2 } from 'lucide-react'
import { useEffect, useId, useRef } from 'react'
import { bulkAvailability } from '../../server/actions/availability'
import type { Role } from '../../server/auth/policy'
import type { BulkAction } from '../../workflows/bulkActions'
import { hasSelection, type LoadedState, type Selection } from '../../workflows/selection'
import { buttonClass, plural } from './actionStyles'

const bulkActions: { action: BulkAction; label: string; icon: typeof Ban }[] = [
  { action: 'cancel', label: 'Cancel selected', icon: Ban },
  { action: 'resume', label: 'Resume selected', icon: Play },
  { action: 'delete', label: 'Delete selected', icon: Trash2 },
]

type Props = {
  role: Role
  schemaVersion: number
  selection: Selection
  loadedCount: number
  loadedState: LoadedState
  onToggleLoaded: () => void
  onSelectAllMatching: () => void
  onClear: () => void
  onStart: (action: BulkAction, opener: HTMLButtonElement) => void
  busy: boolean
}

export function selectionWords(selection: Selection): string {
  return selection.allMatching
    ? 'Every workflow matching the current filters is selected'
    : `${plural(selection.ids.size)} selected`
}

export function BulkBar({
  role,
  schemaVersion,
  selection,
  loadedCount,
  loadedState,
  onToggleLoaded,
  onSelectAllMatching,
  onClear,
  onStart,
  busy,
}: Props) {
  const reasonId = useId()
  const loaded = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (loaded.current !== null) {
      loaded.current.indeterminate = loadedState === 'some'
    }
  }, [loadedState])
  const selected = hasSelection(selection)
  return (
    <section
      aria-label="Bulk actions"
      data-bulk-bar
      className={`mb-3 rounded-ui border border-line bg-surface p-3 text-[13px] ${selected ? '' : 'max-lg:hidden'}`}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex items-center gap-2 lg:min-h-[24px]">
          <input
            ref={loaded}
            type="checkbox"
            data-select-loaded
            checked={loadedState === 'all'}
            onChange={onToggleLoaded}
          />
          Select all {loadedCount.toLocaleString('en-US')} loaded
        </label>
        <p role="status" data-selection-summary className="font-semibold">
          {selected ? selectionWords(selection) : 'Nothing selected'}
        </p>
        {loadedState === 'all' && !selection.allMatching && (
          <button
            type="button"
            data-select-matching
            onClick={onSelectAllMatching}
            className={buttonClass}
          >
            Select every workflow matching the current filters
          </button>
        )}
        {selected && (
          <button type="button" data-clear-selection onClick={onClear} className={buttonClass}>
            Clear selection
          </button>
        )}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
        {bulkActions.map(({ action, label, icon: Icon }) => {
          const state = bulkAvailability(action, role, schemaVersion)
          const reason = state.enabled ? null : state.reason
          return (
            <li key={action} data-bulk-item={action} className="max-w-[18rem]">
              <button
                type="button"
                data-bulk-action={action}
                data-available={state.enabled}
                disabled={!state.enabled || !selected || busy}
                aria-describedby={reason === null ? undefined : `${reasonId}-${action}`}
                onClick={(event) => onStart(action, event.currentTarget)}
                className={buttonClass}
              >
                <Icon aria-hidden="true" size={14} /> {label}
              </button>
              {reason !== null && (
                <p
                  id={`${reasonId}-${action}`}
                  data-bulk-reason={action}
                  className="mt-[2px] text-[12px] text-muted"
                >
                  {reason}
                </p>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

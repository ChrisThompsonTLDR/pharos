import { type RefObject, useEffect } from 'react'
import { moveFocusInto } from './focusReturn'

const focusable =
  'a[href], button:not(:disabled), input:not(:disabled):not([type=hidden]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'

/**
 * Where Tab or Shift+Tab goes from `current` inside a dialog whose focusable controls are
 * `items`. The dialog itself (focused on open), the last control and the first control wrap
 * around, so focus never leaves the dialog. Returns null when the browser's own move stays
 * inside.
 */
export function trappedTarget<T>(
  items: readonly T[],
  current: T | null,
  dialog: T,
  backward: boolean,
): T | null {
  const first = items[0]
  const last = items.at(-1)
  if (first === undefined || last === undefined) {
    return dialog
  }
  if (current === null || current === dialog) {
    return backward ? last : first
  }
  if (backward && current === first) {
    return last
  }
  if (!backward && current === last) {
    return first
  }
  return null
}

/**
 * Keyboard behavior of an inline confirmation dialog: focus moves into it on open, Tab and
 * Shift+Tab stay inside, and focus returns to the control that opened it when it closes.
 * Escape stays with the dialog's own handler because a busy dialog must ignore it.
 */
export function useDialogFocus(panel: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const node = panel.current
    if (node === null) {
      return
    }
    const giveBack = moveFocusInto(node)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') {
        return
      }
      const items = [...node.querySelectorAll<HTMLElement>(focusable)].filter((item) =>
        item.checkVisibility(),
      )
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const target = trappedTarget(items, active, node, event.shiftKey)
      if (target !== null) {
        event.preventDefault()
        target.focus()
      }
    }
    node.addEventListener('keydown', onKeyDown)
    return () => {
      node.removeEventListener('keydown', onKeyDown)
      giveBack()
    }
  }, [panel])
}

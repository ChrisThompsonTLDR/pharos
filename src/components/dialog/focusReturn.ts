import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react'

export function focusIsLost(): boolean {
  const active = document.activeElement
  return active === null || active === document.body || active.matches(':disabled')
}

/** Moves focus into `node`. The returned function gives it back to the control that had it. */
export function moveFocusInto(node: HTMLElement, target: HTMLElement = node): () => void {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  target.focus()
  return () => {
    const lost = focusIsLost() || node.contains(document.activeElement)
    if (lost && opener?.isConnected && opener !== document.body) {
      opener.focus()
    }
  }
}

/** For a form that opens in place without being a dialog. */
export function useOpenedFormFocus(
  form: RefObject<HTMLElement | null>,
  firstField: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (form.current === null || firstField.current === null) {
      return
    }
    return moveFocusInto(form.current, firstField.current)
  }, [form, firstField])
}

/**
 * A control that turns itself off while its request runs loses focus. This gives focus back when
 * the request ends, or to `result` when that control is gone.
 */
export function useFocusAfterBusy(busy: boolean, result: RefObject<HTMLElement | null>) {
  const held = useRef<HTMLElement | null>(null)
  const wasBusy = useRef(false)
  useLayoutEffect(() => {
    if (busy && !wasBusy.current) {
      const active = document.activeElement
      held.current = active instanceof HTMLElement && active !== document.body ? active : null
    }
    if (!busy && wasBusy.current && focusIsLost()) {
      const back = held.current
      if (back?.isConnected && !back.matches(':disabled')) {
        back.focus()
      } else {
        result.current?.focus()
      }
    }
    wasBusy.current = busy
  }, [busy, result])
}

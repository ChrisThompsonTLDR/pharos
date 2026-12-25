import type { Page } from '@playwright/test'

/** Elements with `overflow: hidden` that may cut text because a title or tooltip shows the rest. */
const clippedWithTitle = '[title]'

const touchSize = 44
const inlineLinkSize = 24

export type Measured = { kind: string; what: string }

export async function measureLayout(page: Page): Promise<Measured[]> {
  return page.evaluate(
    ({ touchSize, inlineLinkSize, clippedWithTitle }) => {
      const found: { kind: string; what: string }[] = []
      // Fixture data gets a fresh run prefix and random ids on every run; keep them out of the keys.
      const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(-\d+)?/g
      const runPrefix = /screens?-[0-9a-f]{8}/g
      const label = (el: Element) => {
        const name =
          el.getAttribute('aria-label') ??
          (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
        const id = el.id === '' ? '' : `#${el.id}`
        const stable = name.replace(uuid, '<id>').replace(runPrefix, '<run>')
        return `${el.tagName.toLowerCase()}${id} "${stable}"`
      }
      // A select that shows the run's random connection name is as wide as that name's glyphs.
      const widthOf = (el: Element, width: number) =>
        el instanceof HTMLSelectElement &&
        new RegExp(runPrefix.source).test(el.selectedOptions[0]?.text ?? '')
          ? '<w>'
          : String(Math.round(width))
      // Visually hidden text (an sr-only class, or one behind a breakpoint prefix) is 1 px or less.
      const hiddenByClip = (el: Element) => {
        for (let node: Element | null = el; node !== null; node = node.parentElement) {
          const box = node.getBoundingClientRect()
          if (box.width <= 1 && box.height <= 1) return true
        }
        return false
      }
      const root = document.documentElement
      if (root.scrollWidth - root.clientWidth > 0) {
        found.push({
          kind: 'sideways scroll',
          what: `the page is ${root.scrollWidth - root.clientWidth} px wider than the window`,
        })
      }

      const isInline = (el: Element) => {
        if (el.tagName !== 'A') return false
        return [...(el.parentElement?.childNodes ?? [])].some(
          (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '',
        )
      }
      const targets = document.querySelectorAll(
        'button, a[href], select, input:not([type=hidden]), [role=tab], [role=button], [role=link], [role=checkbox], summary',
      )
      for (const el of targets) {
        if (!el.checkVisibility()) continue
        if (hiddenByClip(el)) continue
        const asCheckbox = el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type)
        const area = (asCheckbox ? el.closest('label') : null) ?? el
        const box = area.getBoundingClientRect()
        if (box.width === 0 || box.height === 0) continue
        const wanted = isInline(el) ? inlineLinkSize : touchSize
        if (box.width < wanted || box.height < wanted) {
          found.push({
            kind: 'touch target',
            what: `${label(el)} is ${widthOf(el, box.width)} x ${Math.round(box.height)} px, needs ${wanted}`,
          })
        }
      }

      for (const el of document.querySelectorAll('button, a[href], summary')) {
        if (!el.checkVisibility() || hiddenByClip(el) || isInline(el)) continue
        if (el.scrollWidth <= el.clientWidth || el.clientWidth === 0) continue
        found.push({
          kind: 'spilling text',
          what: `${label(el)} holds ${el.scrollWidth} px of content in ${el.clientWidth} px`,
        })
      }

      for (const el of document.querySelectorAll('*')) {
        const style = getComputedStyle(el)
        if (style.overflowX !== 'hidden' && style.overflow !== 'hidden') continue
        if (el.scrollWidth <= el.clientWidth) continue
        if (el.closest(clippedWithTitle) !== null) continue
        if (hiddenByClip(el)) continue
        found.push({
          kind: 'clipped text',
          what: `${label(el)} is ${el.scrollWidth} px of content in ${el.clientWidth} px`,
        })
      }
      return found
    },
    { touchSize, inlineLinkSize, clippedWithTitle },
  )
}

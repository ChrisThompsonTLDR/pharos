import { Link, useLocation, useRouter } from '@tanstack/react-router'
import { ChevronLeft, ChevronRight, CircleAlert, LoaderCircle } from 'lucide-react'
import { type MouseEvent, useCallback, useEffect, useRef, useState } from 'react'
import { endRelease, hasMountedTables, releaseMountedTables } from '../../workflows/releaseOnLeave'
import { tapLink } from '../responsive/touch'
import { type Role, tabsFor } from './tabs'

const base = `px-3 py-2 whitespace-nowrap ${tapLink}`

type Target = { to: string; label: string; href: string }

export function TopTabs({ role }: { role: Role }) {
  const router = useRouter()
  const pending = useRef<Target | null>(null)
  const [leaving, setLeaving] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const strip = useRef<HTMLElement | null>(null)
  const [more, setMore] = useState({ before: false, after: false })
  const { pathname } = useLocation()

  const measure = useCallback(() => {
    const el = strip.current
    if (el === null) return
    const before = el.scrollLeft > 1
    const after = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    setMore((previous) =>
      previous.before === before && previous.after === after ? previous : { before, after },
    )
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname is the trigger, the active tab is read from the DOM
  useEffect(() => {
    const el = strip.current
    if (el === null) return
    el.querySelector('[aria-current="page"]')?.scrollIntoView({
      inline: 'nearest',
      block: 'nearest',
    })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [pathname, measure])

  async function leave(first: Target) {
    const from = router.state.location.href
    try {
      await releaseMountedTables()
      const target = pending.current
      if (target === null || router.state.location.href !== from) return
      await router.navigate({ to: target.to })
    } catch (error) {
      const label = pending.current?.label ?? first.label
      setFailure(
        `Could not open ${label}: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      pending.current = null
      endRelease()
      setLeaving(null)
    }
  }

  function onClick(event: MouseEvent<HTMLAnchorElement>, target: Target) {
    const plain =
      event.button === 0 && !(event.metaKey || event.altKey || event.ctrlKey || event.shiftKey)
    if (!plain) return
    if (pending.current !== null) {
      event.preventDefault()
      pending.current = target
      setLeaving(target.label)
      return
    }
    if (target.href === router.state.location.href || !hasMountedTables()) return
    event.preventDefault()
    pending.current = target
    setFailure(null)
    setLeaving(target.label)
    void leave(target)
  }

  const fade = 'pointer-events-none absolute inset-y-0 flex w-8 items-center text-muted sm:hidden'
  return (
    <div className="relative">
      {more.before && (
        <span
          aria-hidden="true"
          className={`${fade} left-0 justify-start bg-linear-to-r from-surface from-40% to-transparent`}
        >
          <ChevronLeft size={14} />
        </span>
      )}
      {more.after && (
        <span
          aria-hidden="true"
          className={`${fade} right-0 justify-end bg-linear-to-l from-surface from-40% to-transparent`}
        >
          <ChevronRight size={14} />
        </span>
      )}
      <nav
        ref={strip}
        onScroll={measure}
        aria-label="Sections"
        aria-busy={leaving !== null}
        className="flex items-center gap-1 border-b border-line bg-surface px-4 max-sm:overflow-x-auto max-sm:overflow-y-hidden"
      >
        {tabsFor(role).map((tab) => (
          <Link
            key={tab.to}
            to={tab.to}
            activeOptions={{ exact: tab.to === '/' }}
            onClick={(event) =>
              onClick(event, {
                to: tab.to,
                label: tab.label,
                href: router.buildLocation({ to: tab.to }).href,
              })
            }
            className={`${base} text-muted`}
            activeProps={{
              className: `${base} -mb-px border-b-2 border-accent font-semibold text-ink`,
            }}
          >
            {tab.label}
          </Link>
        ))}
        {leaving !== null && (
          <span
            data-leaving
            role="status"
            className="flex items-center gap-1 pl-2 text-[12px] text-muted"
          >
            <LoaderCircle aria-hidden="true" size={12} className="spin" /> Leaving for {leaving}
          </span>
        )}
        {failure !== null && (
          <span data-leave-failed role="alert" className="flex items-center gap-1 pl-2 text-danger">
            <CircleAlert aria-hidden="true" size={12} /> {failure}
          </span>
        )}
      </nav>
    </div>
  )
}

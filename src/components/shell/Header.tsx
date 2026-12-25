import { ChevronDown, Database, KeyRound, LogOut, Menu, RefreshCw, User, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { BrandMark } from './BrandMark'
import type { Role } from './tabs'

export const TIME_RANGES = ['1h', '24h', '7d', 'custom'] as const
export type TimeRange = (typeof TIME_RANGES)[number]

export type CustomRange = { fromMs: number; toMs: number }

export type HeaderProps = {
  connections: string[]
  connection: string
  onConnectionChange: (connection: string) => void
  applications: string[]
  application: string
  onApplicationChange: (application: string) => void
  applicationDisabled?: boolean
  applicationsNote?: string
  disabledRanges?: readonly TimeRange[]
  rangeLimitNote?: string
  rangeFixed?: { label: string; reason: string }
  range: TimeRange | 'default'
  onRangeChange: (range: TimeRange) => void
  customRange?: CustomRange
  onCustomRangeChange?: (range: CustomRange) => void
  refreshLabel: string
  user: { name: string; role: Role }
  onSignOut?: () => void
  accountHref?: string
  canManageConnections?: boolean
  connectionError?: string
}

const chip =
  'inline-flex max-w-full items-center gap-[4px] whitespace-nowrap rounded-full border border-line bg-surface-2 px-[8px] py-[1px] text-[12px]'
const tap = 'max-lg:min-h-[44px]'
const input = `rounded-ui border border-control bg-surface px-[8px] py-[4px] text-ink ${tap}`

function toLocalInput(ms: number): string {
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function CustomRangeInputs({
  range,
  onChange,
}: {
  range: CustomRange
  onChange: (range: CustomRange) => void
}) {
  const [problem, setProblem] = useState<string | null>(null)
  const start = useRef<HTMLInputElement>(null)
  const end = useRef<HTMLInputElement>(null)
  useEffect(() => {
    for (const [input, ms] of [
      [start.current, range.fromMs],
      [end.current, range.toMs],
    ] as const) {
      if (input !== null && input.value !== toLocalInput(ms)) {
        input.value = toLocalInput(ms)
      }
    }
  }, [range.fromMs, range.toMs])
  function change(form: HTMLElement | null) {
    const read = (name: string) =>
      new Date((form?.querySelector(`[name="${name}"]`) as HTMLInputElement | null)?.value ?? '')
    const fromMs = read('range-from').getTime()
    const toMs = read('range-to').getTime()
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
      setProblem('Enter both a start and an end.')
    } else if (fromMs >= toMs) {
      setProblem('The start must be before the end.')
    } else {
      setProblem(null)
      onChange({ fromMs, toMs })
    }
  }
  return (
    <fieldset
      className="flex flex-wrap items-center gap-2"
      onChange={(event) => change(event.currentTarget)}
    >
      <legend className="sr-only">Custom time range</legend>
      <input
        ref={start}
        type="datetime-local"
        name="range-from"
        aria-label="Range start"
        className={input}
        defaultValue={toLocalInput(range.fromMs)}
      />
      <span aria-hidden="true">to</span>
      <input
        ref={end}
        type="datetime-local"
        name="range-to"
        aria-label="Range end"
        className={input}
        defaultValue={toLocalInput(range.toMs)}
      />
      {problem !== null && (
        <span role="alert" className="text-danger">
          {problem}
        </span>
      )}
    </fieldset>
  )
}

export function Header(props: HeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  return (
    <header className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line bg-surface px-4 py-[6px] max-lg:py-[3px] lg:h-12 lg:flex-nowrap lg:py-0">
      <div className="flex items-center gap-2 whitespace-nowrap font-semibold">
        <BrandMark size={24} /> <span>Pharos</span>
      </div>
      <label className={`${chip} ${tap}`}>
        <Database aria-hidden="true" size={12} />
        <span className="sr-only">Connection</span>
        <select
          className="max-w-32 max-lg:min-w-[44px] appearance-none truncate sm:max-w-48 bg-transparent leading-normal"
          value={props.connection}
          disabled={props.connections.length === 0}
          onChange={(event) => props.onConnectionChange(event.target.value)}
        >
          {props.connections.length === 0 && <option value="">No connections</option>}
          {props.connections.length > 0 && props.connection === '' && (
            <option value="" disabled>
              Choose a connection
            </option>
          )}
          {props.connections.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <ChevronDown aria-hidden="true" size={12} />
      </label>
      {props.connectionError !== undefined && (
        <span role="alert" className="text-danger max-sm:order-last max-sm:w-full">
          {props.connectionError}
        </span>
      )}
      <button
        type="button"
        className={`${chip} ${tap} ml-auto text-ink sm:hidden`}
        aria-expanded={menuOpen}
        aria-controls="header-menu"
        onClick={() => setMenuOpen((open) => !open)}
      >
        {menuOpen ? <X aria-hidden="true" size={12} /> : <Menu aria-hidden="true" size={12} />}
        {menuOpen ? 'Close' : 'Menu'}
      </button>
      <div
        id="header-menu"
        className={`${menuOpen ? 'max-sm:flex max-sm:w-full max-sm:flex-col max-sm:items-start max-sm:gap-2 max-sm:pb-2' : 'max-sm:hidden'} sm:contents`}
      >
        {props.canManageConnections === true && (
          <a href="/connections" className={`${chip} ${tap} text-ink`}>
            Manage connections
          </a>
        )}
        <select
          aria-label="Application"
          title={
            props.applicationDisabled === true
              ? 'The application filter applies to the Workflows screen'
              : 'Filters the whole screen to one application'
          }
          className={input}
          disabled={props.applicationDisabled}
          value={props.application}
          onChange={(event) => props.onApplicationChange(event.target.value)}
        >
          <option value="">All applications</option>
          {props.applications.map((name) => (
            <option key={name}>{name}</option>
          ))}
          {props.applicationsNote !== undefined && (
            <option disabled>{props.applicationsNote}</option>
          )}
        </select>
        {props.rangeFixed === undefined ? (
          <select
            aria-label="Time range"
            aria-describedby={props.rangeLimitNote === undefined ? undefined : 'range-limit-note'}
            title={props.rangeLimitNote ?? 'Every query carries a time range'}
            className={input}
            value={props.range}
            onChange={(event) => props.onRangeChange(event.target.value as TimeRange)}
          >
            {props.range === 'default' && <option value="default">panel defaults</option>}
            {TIME_RANGES.map((range) => (
              <option key={range} value={range} disabled={props.disabledRanges?.includes(range)}>
                {range === 'custom' ? 'custom range' : `last ${range}`}
              </option>
            ))}
          </select>
        ) : (
          <select
            aria-label="Time range"
            title={props.rangeFixed.reason}
            className={input}
            disabled
            value="fixed"
          >
            <option value="fixed">{props.rangeFixed.label}</option>
          </select>
        )}
        {props.rangeLimitNote !== undefined && (
          <span id="range-limit-note" className="sr-only">
            {props.rangeLimitNote}
          </span>
        )}
        {props.rangeFixed === undefined &&
          props.range === 'custom' &&
          props.customRange !== undefined && (
            <CustomRangeInputs
              range={props.customRange}
              onChange={(range) => props.onCustomRangeChange?.(range)}
            />
          )}
        <div className="flex flex-wrap items-center gap-2 text-muted sm:ml-auto">
          <span
            className={chip}
            title={`Auto-refresh ${props.refreshLabel}, paused while the tab is hidden`}
          >
            <RefreshCw aria-hidden="true" size={12} /> {props.refreshLabel}
          </span>
          <span className={chip}>
            <User aria-hidden="true" size={12} /> {props.user.name} · {props.user.role}
          </span>
          {props.accountHref !== undefined && (
            <a href={props.accountHref} className={`${chip} ${tap} text-ink`}>
              <KeyRound aria-hidden="true" size={12} /> Change password
            </a>
          )}
          {props.onSignOut !== undefined && (
            <button type="button" className={`${chip} ${tap} text-ink`} onClick={props.onSignOut}>
              <LogOut aria-hidden="true" size={12} /> Sign out
            </button>
          )}
        </div>
      </div>
    </header>
  )
}

import { ArrowDownToLine, FileQuestionMark, FileWarning, LoaderCircle, Lock } from 'lucide-react'
import { type ReactNode, useMemo } from 'react'
import type { PayloadPart } from '../../server/dbos/payload'
import { formatBytes } from '../../workflows/format'
import { viewJsonPayload } from '../../workflows/payloadView'

const textBox =
  'mt-2 max-h-[420px] overflow-auto whitespace-pre-wrap break-words rounded-ui border border-line bg-surface-2 p-2 font-mono text-[12px]'
const loadButton =
  'inline-flex items-center gap-[6px] rounded-ui border border-line bg-surface px-[10px] py-[4px] text-ink hover:bg-surface-2'

export type PayloadLoad = {
  state: 'idle' | 'loading'
  limitBytes: number
  inlineLimitBytes: number
  onLoad: () => void
}

function Notice({
  kind,
  icon,
  children,
}: {
  kind: PayloadPart['kind']
  icon: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div data-payload-kind={kind} className="mt-1 flex items-start gap-2">
      {icon}
      <div className="min-w-0">{children}</div>
    </div>
  )
}

function JsonText({ serialization, text }: { serialization: string; text: string }) {
  const view = useMemo(() => viewJsonPayload(serialization, text), [serialization, text])
  if (view.kind === 'invalid' || view.kind === 'unformatted') {
    return (
      <div data-payload-kind={view.kind}>
        <p className="mt-1 flex items-center gap-2">
          <FileWarning aria-hidden="true" size={16} className="shrink-0" /> {view.reason}{' '}
          {view.kind === 'invalid' ? 'The stored text follows as plain text.' : ''}
        </p>
        <pre data-payload-text className={textBox}>
          {text}
        </pre>
      </div>
    )
  }
  return (
    <div data-payload-kind="json">
      <pre data-payload-text className={textBox}>
        {view.formatted}
      </pre>
      {view.notes !== null && (
        <details className="mt-2">
          <summary className="cursor-pointer text-muted">Type information (superjson)</summary>
          <pre data-payload-notes className={textBox}>
            {view.notes}
          </pre>
        </details>
      )}
    </div>
  )
}

export function PayloadSection({
  side,
  title,
  part,
  emptyWords,
  load,
  noun = 'payload',
  level = 3,
}: {
  side: string
  title: string
  part: PayloadPart
  emptyWords: string
  load: PayloadLoad | null
  noun?: string
  level?: 3 | 4
}) {
  const Heading = level === 3 ? 'h3' : 'h4'
  return (
    <section data-payload={side} aria-label={title} className="mt-3 first:mt-0">
      <Heading className="flex flex-wrap items-baseline gap-x-2 font-semibold">
        {title}
        {'bytes' in part && (
          <span data-payload-size className="font-normal text-muted">
            {formatBytes(part.bytes)}
          </span>
        )}
      </Heading>
      <PartBody part={part} emptyWords={emptyWords} load={load} noun={noun} />
    </section>
  )
}

function PartBody({
  part,
  emptyWords,
  load,
  noun,
}: {
  part: PayloadPart
  emptyWords: string
  load: PayloadLoad | null
  noun: string
}) {
  switch (part.kind) {
    case 'absent':
      return (
        <p data-payload-kind="absent" className="mt-1 text-muted">
          {emptyWords}
        </p>
      )
    case 'json':
      return <JsonText serialization={part.serialization} text={part.text} />
    case 'pickled':
      return (
        <Notice
          kind="pickled"
          icon={<Lock aria-hidden="true" size={16} className="mt-[2px] shrink-0" />}
        >
          <p className="font-semibold">pickled, not decoded</p>
          <p className="text-muted">
            This is a Python pickle of {formatBytes(part.bytes)}. A pickle is never opened here,
            because opening one can run code.
          </p>
        </Notice>
      )
    case 'unknown':
      return (
        <Notice
          kind="unknown"
          icon={<FileQuestionMark aria-hidden="true" size={16} className="mt-[2px] shrink-0" />}
        >
          <p className="font-semibold">
            Format: <span data-payload-format>{part.format ?? 'not recorded'}</span>
          </p>
          <p className="text-muted">
            This {noun} is {formatBytes(part.bytes)} in a format this app does not read, so no
            content is shown.
          </p>
        </Notice>
      )
    case 'large':
      return (
        <Notice
          kind="large"
          icon={<FileWarning aria-hidden="true" size={16} className="mt-[2px] shrink-0" />}
        >
          {load === null || part.bytes > load.limitBytes ? (
            <p>
              This {noun} is {formatBytes(part.bytes)}
              {load === null ? '' : `, over the ${formatBytes(load.limitBytes)} this app will load`}
              . It is not shown.
            </p>
          ) : (
            <>
              <p>
                This {noun} is {formatBytes(part.bytes)}
                {part.bytes > load.inlineLimitBytes
                  ? `, over the ${formatBytes(load.inlineLimitBytes)} that load with the workflow`
                  : ', and the page already holds as much text as it loads at once'}
                . It loads only when you ask.
              </p>
              <button
                type="button"
                data-payload-load
                disabled={load.state === 'loading'}
                onClick={load.onLoad}
                className={`${loadButton} mt-2`}
              >
                {load.state === 'loading' ? (
                  <LoaderCircle aria-hidden="true" size={14} className="spin" />
                ) : (
                  <ArrowDownToLine aria-hidden="true" size={14} />
                )}{' '}
                {load.state === 'loading' ? 'Loading' : `Load ${formatBytes(part.bytes)}`}
              </button>
            </>
          )}
        </Notice>
      )
  }
}

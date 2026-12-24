import { Check, Copy, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { attemptCopy, type CopyResult } from '../../workflows/copyId'
import { Untrusted } from '../Untrusted'

type CopyState = { kind: 'idle' } | CopyResult

const labels: Record<CopyState['kind'], string> = {
  idle: 'Copy',
  copied: 'Copied',
  warn: 'Copy anyway',
  failed: 'Copy',
}

export function CopyIdControls({
  id,
  state,
  onCopy,
}: {
  id: string
  state: CopyState
  onCopy: () => void
}) {
  return (
    <>
      <button
        type="button"
        aria-label={state.kind === 'warn' ? 'Copy workflow id anyway' : 'Copy workflow id'}
        onClick={onCopy}
        className="inline-flex items-center gap-[4px] rounded-ui border border-line px-[6px] py-[2px] text-[12px] text-muted hover:bg-surface-2"
      >
        {state.kind === 'copied' ? (
          <Check aria-hidden="true" size={14} />
        ) : (
          <Copy aria-hidden="true" size={14} />
        )}
        {labels[state.kind]}
      </button>
      <span role="status" className="text-[12px]">
        {state.kind === 'copied' && <span className="sr-only">Workflow id copied</span>}
        {state.kind === 'warn' && (
          <span data-copy-warning className="inline-flex items-start gap-[4px] text-danger">
            <TriangleAlert aria-hidden="true" size={14} className="mt-[2px] shrink-0" />
            <span className="break-all">
              Nothing was copied: this id holds control or invisible characters, shown here as
              codes: <Untrusted text={id} />. Choose Copy anyway to copy it as stored.
            </span>
          </span>
        )}
        {state.kind === 'failed' && (
          <span data-copy-failed className="inline-flex items-center gap-[4px] text-danger">
            <TriangleAlert aria-hidden="true" size={14} /> Copy failed: {state.message}
          </span>
        )}
      </span>
    </>
  )
}

function CopyOneId({ id }: { id: string }) {
  const [state, setState] = useState<CopyState>({ kind: 'idle' })

  useEffect(() => {
    if (state.kind !== 'copied') {
      return
    }
    const timer = setTimeout(() => setState({ kind: 'idle' }), 2_000)
    return () => clearTimeout(timer)
  }, [state])

  async function copy() {
    setState(
      await attemptCopy(id, state.kind === 'warn', (text) => navigator.clipboard.writeText(text)),
    )
  }

  return <CopyIdControls id={id} state={state} onCopy={() => void copy()} />
}

// Keyed by the id, so a warning confirmed for one id never copies another.
export function CopyId({ id }: { id: string }) {
  return <CopyOneId key={id} id={id} />
}

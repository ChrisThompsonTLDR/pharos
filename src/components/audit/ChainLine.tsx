import { ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react'
import type { ChainStatus } from '../../audit/client'

export function ChainLine({ status }: { status: ChainStatus }) {
  if (status.state === 'empty') {
    return (
      <p data-chain="empty" className="flex items-center gap-2 text-muted">
        <ShieldQuestion aria-hidden="true" size={16} /> No chained entries yet
      </p>
    )
  }
  if (status.state === 'broken') {
    return (
      <p
        role="alert"
        data-chain="broken"
        className="flex items-center gap-2 font-semibold text-danger"
      >
        <ShieldAlert aria-hidden="true" size={16} />
        {`Chain BROKEN at entry #${status.brokenAtId}: ${status.reason}`}
      </p>
    )
  }
  return (
    <p data-chain="intact" className="flex items-center gap-2">
      <ShieldCheck aria-hidden="true" size={16} />
      {`Chain intact through entry #${status.throughId} (${status.chainedRows} chained entries)`}
    </p>
  )
}

import { TriangleAlert } from 'lucide-react'

export type BlockedGate = {
  state: 'unsupported' | 'unreachable' | 'unusable'
  connection: string
  message: string
}

const headings: Record<BlockedGate['state'], string> = {
  unsupported: 'Unsupported schema version',
  unreachable: 'The database cannot be reached',
  unusable: 'The connection cannot be used',
}

export function ConnectionGateNotice({ gate }: { gate: BlockedGate }) {
  return (
    <section className="p-4">
      <div role="alert" className="rounded-ui border border-line bg-surface p-6">
        <h1 className="flex items-center gap-2 text-base font-semibold">
          <TriangleAlert aria-hidden="true" size={18} /> {headings[gate.state]}
        </h1>
        <p className="mt-2">
          Connection "{gate.connection}": {gate.message}
        </p>
        <p className="mt-2 text-muted">
          No query runs against this database while this is so. Choose another connection in the
          header, or fix the database.
        </p>
      </div>
    </section>
  )
}

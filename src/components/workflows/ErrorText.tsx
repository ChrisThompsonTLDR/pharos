import type { ErrorView } from '../../workflows/errorView'
import { formatBytes } from '../../workflows/format'
import { Untrusted } from '../Untrusted'

export function ErrorText({
  view,
  messageAttribute = 'data-error-message',
}: {
  view: ErrorView
  messageAttribute?: string
}) {
  const marker = { [messageAttribute]: '' }
  switch (view.kind) {
    case 'none':
      return <p>No error text is stored for this workflow.</p>
    case 'message':
      return (
        <p className="break-words">
          {view.name !== null && (
            <span className="font-mono font-semibold">
              <Untrusted text={view.name} />:{' '}
            </span>
          )}
          <span {...marker}>{view.message}</span>
        </p>
      )
    case 'pickled':
      return (
        <p>
          The error is pickled, not decoded ({formatBytes(view.bytes)}). A pickle is never opened
          here.
        </p>
      )
    case 'too-large':
      return (
        <p>The error is {formatBytes(view.bytes)}, too large to show here. It is not shown here.</p>
      )
    case 'text':
      return (
        <pre {...marker} className="whitespace-pre-wrap break-words font-mono text-[12px]">
          {view.text}
        </pre>
      )
  }
}

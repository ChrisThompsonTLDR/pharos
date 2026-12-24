import { STATUS_META, type WorkflowStatus } from './statuses'

export function StatusBadge({ status }: { status: WorkflowStatus }) {
  const meta = STATUS_META[status]
  const Icon = meta.icon
  return (
    <span
      data-status={status}
      className={`inline-flex items-center gap-[4px] whitespace-nowrap rounded-[4px] border border-current px-[6px] text-[12px] leading-[20px] font-semibold ${meta.textClass}`}
    >
      <Icon aria-hidden="true" size={14} className={meta.spin ? 'spin' : undefined} />
      <span>{meta.label}</span>
    </span>
  )
}

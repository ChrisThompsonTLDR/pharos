import {
  Ban,
  CircleCheck,
  CirclePause,
  Inbox,
  LoaderCircle,
  type LucideIcon,
  OctagonX,
  Timer,
  TriangleAlert,
} from 'lucide-react'

export type WorkflowStatus =
  | 'SUCCESS'
  | 'ERROR'
  | 'PENDING'
  | 'ENQUEUED'
  | 'DELAYED'
  | 'CANCELLED'
  | 'SUSPENDED'
  | 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'

export type StatusMeta = {
  icon: LucideIcon
  label: string
  textClass: string
  spin: boolean
}

export const STATUS_META = {
  SUCCESS: { icon: CircleCheck, label: 'SUCCESS', textClass: 'text-ok', spin: false },
  ERROR: { icon: OctagonX, label: 'ERROR', textClass: 'text-danger', spin: false },
  PENDING: { icon: LoaderCircle, label: 'PENDING', textClass: 'text-info', spin: true },
  ENQUEUED: { icon: Inbox, label: 'ENQUEUED', textClass: 'text-idle', spin: false },
  DELAYED: { icon: Timer, label: 'DELAYED', textClass: 'text-warn', spin: false },
  CANCELLED: { icon: Ban, label: 'CANCELLED', textClass: 'text-idle', spin: false },
  SUSPENDED: { icon: CirclePause, label: 'SUSPENDED', textClass: 'text-warn', spin: false },
  MAX_RECOVERY_ATTEMPTS_EXCEEDED: {
    icon: TriangleAlert,
    label: 'MAX RETRIES',
    textClass: 'text-danger',
    spin: false,
  },
} as const satisfies Record<WorkflowStatus, StatusMeta>

export const WORKFLOW_STATUSES = Object.keys(STATUS_META) as WorkflowStatus[]

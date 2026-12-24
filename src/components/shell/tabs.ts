import {
  CalendarClock,
  Gauge,
  Layers,
  type LucideIcon,
  ScrollText,
  Server,
  Users,
  Workflow,
} from 'lucide-react'

export type Role = 'viewer' | 'operator' | 'admin'

export type TabDefinition = {
  to: '/' | '/workflows' | '/queues' | '/schedules' | '/executors' | '/audit-log' | '/users'
  label: string
  icon: LucideIcon
  adminOnly: boolean
}

export const TABS: readonly TabDefinition[] = [
  { to: '/', label: 'Overview', icon: Gauge, adminOnly: false },
  { to: '/workflows', label: 'Workflows', icon: Workflow, adminOnly: false },
  { to: '/queues', label: 'Queues', icon: Layers, adminOnly: false },
  { to: '/schedules', label: 'Schedules', icon: CalendarClock, adminOnly: false },
  { to: '/executors', label: 'Executors', icon: Server, adminOnly: false },
  { to: '/audit-log', label: 'Audit log', icon: ScrollText, adminOnly: true },
  { to: '/users', label: 'Users', icon: Users, adminOnly: true },
]

export function tabsFor(role: Role): TabDefinition[] {
  return TABS.filter((tab) => !tab.adminOnly || role === 'admin')
}

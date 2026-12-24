export type DetailTab = 'Timeline' | 'Steps' | 'Input / Output' | 'Events and streams' | 'Related'

export type Screen = {
  name: string
  route: string
  /** Only the signed-out login page is scanned before the sign-in. */
  signedOut?: boolean
  /** A workflow is selected and this detail tab is open. */
  detailTab?: DetailTab
  /** Waits for the real rows, not the loading state. */
  rows?: string
}

export const detailTabs: readonly DetailTab[] = [
  'Timeline',
  'Steps',
  'Input / Output',
  'Events and streams',
  'Related',
]

export const screens: readonly Screen[] = [
  { name: 'Login', route: '/login', signedOut: true },
  { name: 'Overview', route: '/' },
  { name: 'Workflows', route: '/workflows', rows: '[data-workflow-id]' },
  ...detailTabs.map((tab) => ({
    name: `Workflow detail, ${tab}`,
    route: '/workflows',
    detailTab: tab,
  })),
  { name: 'Queues', route: '/queues', rows: '[data-queue-name]' },
  { name: 'Schedules', route: '/schedules', rows: '[data-schedule-name]' },
  { name: 'Executors', route: '/executors' },
  { name: 'Audit log', route: '/audit-log' },
  { name: 'Connections', route: '/connections' },
  { name: 'Users', route: '/users' },
  { name: 'Account', route: '/account' },
]

/** Page routes of the generated route tree that are not a screen a person uses, with the reason. */
export const notScreens: Readonly<Record<string, string>> = {
  '/health': 'a machine endpoint that answers JSON for the container health check',
  '/design': 'the developer reference for the design tokens, not a screen of the product',
}

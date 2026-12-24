import type { ShellSession } from './AppShell'

export const PLACEHOLDER_SESSION: ShellSession = {
  connections: ['prod-orders (schema 132)'],
  applications: ['shop-api', 'billing-svc', 'catalog-py'],
  pathname: '/workflows',
  refreshLabel: 'every 5 s',
  user: { name: 'alice', role: 'operator' },
}

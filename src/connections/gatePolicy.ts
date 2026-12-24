export const exemptFromGate: ReadonlySet<string> = new Set([
  '/login',
  '/connections',
  '/users',
  '/health',
])

export function needsGate(pathname: string): boolean {
  const first = `/${pathname.split('/').find((segment) => segment !== '') ?? ''}`.toLowerCase()
  return !exemptFromGate.has(first)
}

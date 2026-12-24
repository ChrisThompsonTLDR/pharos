import { TriangleAlert } from 'lucide-react'

export function NoAuthBanner() {
  return (
    <div
      role="alert"
      data-testid="no-auth-banner"
      className="flex items-center gap-2 border-b border-warn bg-surface-2 px-4 py-[6px] font-semibold text-warn"
    >
      <TriangleAlert aria-hidden="true" size={16} />
      No authentication is active. The anonymous user acts as an admin, and every action is
      attributed to anonymous.
    </div>
  )
}

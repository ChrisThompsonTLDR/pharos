// Which DBOS SDK release writes which system-database schema. Each release writes columns that its own
// migrations add, so an older schema fails with 42703, and a newer one is left half updated:
// - 5.6.0 leaves archive_pending (134) set after a resume and does not wake result_waiter_ids (136).
// - 5.7.0 needs both, and a fork drops object_name and object_id (137).
// - 5.9.0 needs those and the schedule columns of 139. Migrations 140 to 142 add indexes and a function.
// No stable release ends at 134, 135, 137 or 138: a database is there only inside an upgrade.
export const clientWindows = [
  { sdk: '5.6.0', min: 125, max: 133 },
  { sdk: '5.7.0', min: 136, max: 136 },
  { sdk: '5.9.0', min: 139, max: 142 },
] as const

export type ClientSdk = (typeof clientWindows)[number]['sdk']

export function clientSdkFor(schemaVersion: number): ClientSdk | null {
  if (!Number.isInteger(schemaVersion)) {
    return null
  }
  return (
    clientWindows.find((window) => schemaVersion >= window.min && schemaVersion <= window.max)
      ?.sdk ?? null
  )
}

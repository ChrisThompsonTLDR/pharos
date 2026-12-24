import { type FixtureHandle, uiAdmin, uiEncryptionKey } from './config.ts'

export function uiEnv(fixture: FixtureHandle): Record<string, string> {
  return {
    PHAROS_STORE_URL: fixture.storeUrl,
    PHAROS_AUTH_MODE: 'local',
    PHAROS_ADMIN_USERNAME: uiAdmin.username,
    PHAROS_ADMIN_PASSWORD: uiAdmin.password,
    PHAROS_ENCRYPTION_KEY: uiEncryptionKey,
    PHAROS_POLL_OVERVIEW_SECONDS: '2',
    PHAROS_BULK_CAP: '300',
  }
}

export function noAuthUiEnv(fixture: FixtureHandle): Record<string, string> {
  return {
    PHAROS_STORE_URL: fixture.storeUrl,
    PHAROS_AUTH_MODE: 'insecure-no-auth',
    PHAROS_NO_AUTH_LISTEN_ALL: 'true',
    PHAROS_ENCRYPTION_KEY: uiEncryptionKey,
  }
}

import { getApp, getConnectionDeps } from '../runtime'
import type { OverviewDeps } from './endpoints'

export function getOverviewDeps(): OverviewDeps {
  return {
    ...getConnectionDeps(),
    pollOverviewSeconds: getApp().config.pollOverviewSeconds,
  }
}

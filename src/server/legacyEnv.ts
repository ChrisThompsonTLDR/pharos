import type { Env } from './config'

const oldPrefix = 'DBOS_UI_'
const newPrefix = 'PHAROS_'

export function legacyEnvProblem(env: Env): string | undefined {
  const old = Object.keys(env).find((name) => name.startsWith(oldPrefix))
  if (old === undefined) {
    return undefined
  }
  return `${old} is set, and the ${oldPrefix}* variables were renamed: use ${newPrefix}${old.slice(oldPrefix.length)} instead (see "Upgrading from dbos-ui" in the operations guide)`
}

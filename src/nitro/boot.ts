import { definePlugin } from 'nitro'
import { startChainAnchor } from '../server/audit/chain'
import { noAuthBind } from '../server/config'
import { closeReadPools } from '../server/dbos/gate'
import { health, setApp } from '../server/runtime'
import { startOrExit } from '../server/startup'

export default definePlugin(async (nitroApp) => {
  // Nitro runs this plugin's synchronous start before it reads HOST and listens (docs/security-review.md, S-BIND-1).
  const bind = noAuthBind(process.env)
  if (bind.kind === 'refuse') {
    console.error(`Pharos cannot start: ${bind.message}`)
    process.exit(1)
  }
  if (bind.kind === 'loopback') {
    process.env.HOST = bind.host
    console.error(`insecure-no-auth: listening on ${bind.host} only`)
  }
  const app = await startOrExit(process.env, health, console.error, process.exit)
  setApp(app)
  const stopChainAnchor = startChainAnchor(app.store.pool, console.log, console.error)
  nitroApp.hooks.hook('close', async () => {
    stopChainAnchor()
    await closeReadPools()
    await app.store.close()
  })
})

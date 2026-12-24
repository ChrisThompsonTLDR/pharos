import { describe, expect, it } from 'vitest'
import { createHealth } from './health'
import { startOrExit } from './startup'

function recorder() {
  const messages: string[] = []
  const exits: number[] = []
  return {
    messages,
    exits,
    log: (message: string) => messages.push(message),
    exit: (code: number) => {
      exits.push(code)
      throw new Error('exit')
    },
  }
}

describe('startOrExit', () => {
  it('logs a message naming the setting, exits non-zero and never marks ready when configuration is missing', async () => {
    const health = createHealth()
    const out = recorder()
    await expect(startOrExit({}, health, out.log, out.exit)).rejects.toThrow('exit')
    expect(out.exits).toEqual([1])
    expect(out.messages.join('\n')).toMatch(/PHAROS_STORE_URL is required/)
    expect(health.check().status).toBe(503)
  })

  it('refuses to start without an auth mode', async () => {
    const health = createHealth()
    const out = recorder()
    await expect(
      startOrExit({ PHAROS_STORE_URL: 'postgres://localhost/x' }, health, out.log, out.exit),
    ).rejects.toThrow('exit')
    expect(out.messages.join('\n')).toMatch(/PHAROS_AUTH_MODE is required/)
    expect(health.check().status).toBe(503)
  })

  it('does not swallow errors that are not configuration or store errors', async () => {
    const health = createHealth()
    const out = recorder()
    const broken = new Proxy(
      {},
      {
        get() {
          throw new TypeError('boom')
        },
      },
    )
    await expect(startOrExit(broken, health, out.log, out.exit)).rejects.toThrow('boom')
    expect(out.exits).toEqual([])
  })
})

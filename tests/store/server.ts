import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', '..')
const entry = join(root, '.output', 'server', 'index.mjs')

export type Settings = Record<string, string>

export const testEncryptionKey = Buffer.alloc(32, 11).toString('base64')
export const otherEncryptionKey = Buffer.alloc(32, 12).toString('base64')

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => {
        if (address === null || typeof address === 'string') {
          reject(new Error('no port'))
        } else {
          resolve(address.port)
        }
      })
    })
  })
}

function launch(settings: Settings, port: number) {
  if (!existsSync(entry)) {
    throw new Error(`${entry} does not exist; run npm run build first`)
  }
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? '',
      PORT: String(port),
      HOST: '127.0.0.1',
      PHAROS_ENCRYPTION_KEY: testEncryptionKey,
      ...settings,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const chunks: string[] = []
  child.stdout.on('data', (chunk) => chunks.push(String(chunk)))
  child.stderr.on('data', (chunk) => chunks.push(String(chunk)))
  const exited = new Promise<number | null>((resolve) =>
    child.once('exit', (code) => resolve(code)),
  )
  return { child, exited, output: () => chunks.join('') }
}

const stopTimeoutMs = 30_000

function killedAfterTimeout(child: ChildProcess): boolean {
  return child.signalCode === 'SIGKILL'
}

function stop(child: ChildProcess) {
  child.kill('SIGTERM')
}

export async function runUntilExit(settings: Settings, timeoutMs = 20_000) {
  const { child, exited, output } = launch(settings, await freePort())
  const timer = setTimeout(() => stop(child), timeoutMs)
  try {
    const status = await exited
    return { status, output: output() }
  } finally {
    clearTimeout(timer)
  }
}

export async function startServer(settings: Settings, timeoutMs = 20_000) {
  const port = await freePort()
  const { child, exited, output } = launch(settings, port)
  let running = true
  void exited.then(() => {
    running = false
  })
  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!running) {
      throw new Error(`the server exited before it became healthy:\n${output()}`)
    }
    if (Date.now() > deadline) {
      stop(child)
      await exited
      throw new Error(`the server was not healthy within ${timeoutMs} ms:\n${output()}`)
    }
    try {
      const response = await fetch(`${baseUrl}/health`)
      if (response.status === 200) {
        break
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return {
    baseUrl,
    output,
    async stop() {
      stop(child)
      const timer = setTimeout(() => child.kill('SIGKILL'), stopTimeoutMs)
      try {
        await exited
        if (killedAfterTimeout(child)) {
          throw new Error(
            `the server did not exit within ${stopTimeoutMs} ms of SIGTERM and was killed:\n${output()}`,
          )
        }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

export async function runUntilHealthy(settings: Settings, timeoutMs = 20_000) {
  const server = await startServer(settings, timeoutMs)
  await server.stop()
  return { output: server.output() }
}

import { spawn, spawnSync } from 'node:child_process'

export type DockerResult = { code: number; stdout: string; stderr: string }

export const dockerTimeoutMs = 120_000
export const dockerBuildTimeoutMs = 600_000
export const dockerWorkTimeoutMs = 300_000

export class DockerTimeoutError extends Error {
  constructor(args: string[], timeoutMs: number) {
    super(
      `docker ${args.slice(0, 3).join(' ')} did not finish within ${timeoutMs / 1000} seconds and was stopped; the Docker daemon is not answering`,
    )
    this.name = 'DockerTimeoutError'
  }
}

function failIfTimedOut(
  r: { error?: Error; status: number | null },
  args: string[],
  timeoutMs: number,
): void {
  if (r.error === undefined) return
  const { code } = r.error as NodeJS.ErrnoException
  if (code === 'ETIMEDOUT') throw new DockerTimeoutError(args, timeoutMs)
  if (code === 'EPIPE' && r.status !== 0) return
  throw r.error
}

export function docker(
  args: string[],
  input?: string | Buffer,
  timeoutMs = dockerTimeoutMs,
): string {
  const r = spawnSync('docker', args, {
    input,
    maxBuffer: 1 << 30,
    encoding: 'utf8',
    timeout: timeoutMs,
  })
  failIfTimedOut(r, args, timeoutMs)
  if (r.status !== 0) {
    throw new Error(`docker ${args.slice(0, 3).join(' ')} failed (${r.status}): ${r.stderr.trim()}`)
  }
  return r.stdout
}

export function dockerStreaming(args: string[], timeoutMs?: number): number {
  const r = spawnSync('docker', args, { stdio: 'inherit', timeout: timeoutMs })
  failIfTimedOut(r, args, timeoutMs ?? 0)
  return r.status ?? -1
}

export function dockerBytes(args: string[], timeoutMs = dockerTimeoutMs): Buffer {
  const r = spawnSync('docker', args, { maxBuffer: 1 << 30, timeout: timeoutMs })
  failIfTimedOut(r, args, timeoutMs)
  if (r.status !== 0) {
    throw new Error(
      `docker ${args.slice(0, 3).join(' ')} failed (${r.status}): ${r.stderr.toString().trim()}`,
    )
  }
  return r.stdout
}

export function dockerResult(
  args: string[],
  input?: string | Buffer,
  timeoutMs = dockerTimeoutMs,
): DockerResult {
  const r = spawnSync('docker', args, {
    input,
    maxBuffer: 1 << 30,
    encoding: 'utf8',
    timeout: timeoutMs,
  })
  failIfTimedOut(r, args, timeoutMs)
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr }
}

export function dockerAsync(args: string[], timeoutMs: number): Promise<DockerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { timeout: timeoutMs })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => {
      stdout += d
    })
    child.stderr.on('data', (d) => {
      stderr += d
    })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (signal !== null && child.killed) {
        reject(new DockerTimeoutError(args, timeoutMs))
        return
      }
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

export function log(message: string): void {
  process.stdout.write(`${message}\n`)
}

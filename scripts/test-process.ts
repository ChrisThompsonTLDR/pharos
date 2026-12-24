import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

/** A stopped program gets this time to clean up, as a script does with `docker rm -f`. SIGKILL follows. */
const PATIENCE = 10_000
/** When the program has ended, the processes that it started get this time to end too. */
const GRACE = 1_000
/** What removes the containers of a stopped program gets this time: 60 seconds, or SCRIPTS_TEST_REMOVAL_SECONDS. */
const REMOVAL = removalTime(process.env.SCRIPTS_TEST_REMOVAL_SECONDS)

function removalTime(seconds: string | undefined): number {
  if (seconds === undefined) return 60_000
  if (!/^[1-9]\d*$/.test(seconds))
    throw new Error(
      `SCRIPTS_TEST_REMOVAL_SECONDS is a number of seconds, not ${JSON.stringify(seconds)}`,
    )
  return Number(seconds) * 1000
}

/** The signals that ask this command to stop. */
export const STOPS: NodeJS.Signals[] = ['SIGHUP', 'SIGINT', 'SIGTERM']

type Options = {
  cwd: string
  env: NodeJS.ProcessEnv
  /** Gets each piece of the program's stdout, which still goes to this command's stdout as it comes. */
  onOutput?: (piece: Buffer) => void
  /** Only `onOutput` gets the program's stdout. */
  quiet?: boolean
  /** The program ends after this time, in milliseconds. */
  limit?: number
  /**
   * Removes what the program leaves outside its process group when it is stopped, such as containers. Such a program
   * writes through this command, so that a closed output stops it as a signal does, and the removal still runs.
   */
  remove?: string[]
}

type Running = { group: number; ended: Promise<unknown>; options: Options }
let running: Running | undefined
let stopped = false

function send(group: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-group, signal)
  } catch (error) {
    // No process is left in the group. macOS says EPERM while the dead ones are still listed.
    if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

/**
 * Answers the signals of STOPS: what the command runs ends first, then `leave` ends the command. `say` tells the person
 * who waits what takes the time.
 */
export function onStop(
  leave: (signal: NodeJS.Signals) => never,
  say: (text: string) => void,
): void {
  const answer = async (signal: NodeJS.Signals) => {
    if (stopped) return
    stopped = true
    if (running) {
      const { group, ended, options } = running
      // SIGTERM for each of the signals: a program such as docker goes on after SIGINT.
      send(group, 'SIGTERM')
      await Promise.race([ended.then(() => sleep(GRACE)), sleep(PATIENCE)])
      send(group, 'SIGKILL')
      await ended
      if (options.remove) await removeLeft(options.remove, options, say)
    }
    leave(signal)
  }
  for (const signal of STOPS) process.on(signal, answer)
  // A closed output, as after `| head`, is a stop. After a stop, as after a closed terminal, nothing can be written, and
  // the rest has to happen all the same.
  for (const output of [process.stdout, process.stderr])
    output.on('error', (error: NodeJS.ErrnoException) => {
      if (stopped) return
      if (error.code !== 'EPIPE') throw error
      void answer('SIGPIPE')
    })
}

async function removeLeft(
  [program = '', ...args]: string[],
  { cwd, env }: Options,
  say: (text: string) => void,
): Promise<void> {
  const call = [program, ...args].join(' ')
  say(`removes the containers of this run, for up to ${REMOVAL / 1000} seconds: ${call}`)
  const { ended } = start(program, args, { cwd, env, quiet: true, limit: REMOVAL })
  const problem = await ended
  if (problem) say(`${call} failed (${problem}), so containers of this run can be left`)
}

function start(program: string, args: string[], options: Options) {
  const { cwd, env, onOutput, quiet, limit, remove } = options
  const child = spawn(program, args, {
    cwd,
    env,
    detached: true,
    stdio: [
      'ignore',
      onOutput || quiet || remove ? 'pipe' : 'inherit',
      remove ? 'pipe' : 'inherit',
    ],
  })
  child.stdout?.on('data', (piece: Buffer) => {
    if (!quiet && !stopped) process.stdout.write(piece)
    onOutput?.(piece)
  })
  child.stderr?.on('data', (piece: Buffer) => {
    if (!stopped) process.stderr.write(piece)
  })
  let late = false
  const atLimit = () => {
    late = true
    if (child.pid !== undefined) send(child.pid, 'SIGKILL')
  }
  const timer = limit === undefined ? undefined : setTimeout(atLimit, limit)
  const ended = new Promise<string | undefined>((resolve) => {
    child.on('error', (error) => resolve(error.message))
    child.on('close', (code, signal) => {
      if (late) resolve(`no answer in ${(limit ?? 0) / 1000} seconds`)
      else resolve(code === 0 ? undefined : (signal ?? `exit code ${code}`))
    })
  }).finally(() => clearTimeout(timer))
  return { group: child.pid, ended }
}

/**
 * Runs a program in a process group of its own, so that a stop reaches all that it starts. Returns what went wrong, in
 * words; nothing when it ended with 0.
 */
export async function runProgram(
  program: string,
  args: string[],
  options: Options,
): Promise<string | undefined> {
  const { group, ended } = start(program, args, options)
  if (group !== undefined) running = { group, ended, options }
  const problem = await ended
  // After a stop nothing else may start; onStop ends the command.
  if (stopped) return new Promise(() => {})
  running = undefined
  return problem
}

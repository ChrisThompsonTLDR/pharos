import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { cacheDir, manifest, repoDir, testsDir } from './config.ts'
import { docker, dockerBuildTimeoutMs, dockerResult, dockerStreaming, log } from './docker.ts'
import { runnerImageTag } from './images.ts'
import { readStack, runnerName } from './stack.ts'

function assertPlaywrightImageMatchesPackage(): void {
  const pkg = JSON.parse(readFileSync(join(testsDir, 'package.json'), 'utf8'))
  const version: string = pkg.devDependencies['@playwright/test']
  if (!manifest.playwrightImage.includes(`:v${version}-`)) {
    throw new Error(
      `tests/package.json pins @playwright/test ${version} but versions.json uses ${manifest.playwrightImage}; they must be the same release`,
    )
  }
}

/** Where marketing-screenshots.harness.spec.ts writes inside the runner container. */
export const screenshotsInRunner = '/work/marketing-screenshots'

/** The host directory the screenshots are copied to; undefined when the job is not asked for. */
export function screenshotDirFromEnv(): string | undefined {
  const dir = process.env.PHAROS_SCREENSHOT_DIR
  return dir === undefined || dir === '' ? undefined : dir
}

export function runBrowserTests(
  runId: string,
  playwrightArgs: string[],
  extraEnv: Record<string, string>,
): number {
  assertPlaywrightImageMatchesPackage()
  const stack = readStack(runId)
  const image = runnerImageTag(runId)
  docker(
    [
      'build',
      '-q',
      '-f',
      join(testsDir, 'Dockerfile.e2e'),
      '--build-arg',
      `PLAYWRIGHT_IMAGE=${manifest.playwrightImage}`,
      '-t',
      image,
      repoDir,
    ],
    undefined,
    dockerBuildTimeoutMs,
  )
  const name = runnerName(runId)
  const artifacts = join(cacheDir, 'artifacts', runId)
  rmSync(artifacts, { recursive: true, force: true })
  mkdirSync(artifacts, { recursive: true })
  const envArgs = Object.entries(extraEnv).flatMap(([k, v]) => ['-e', `${k}=${v}`])
  docker([
    'create',
    '--name',
    name,
    '--network',
    stack.network,
    '--label',
    `dbos-ui-e2e.run=${runId}`,
    '--ipc=host',
    '--memory',
    '2g',
    '--memory-swap',
    '2g',
    '-e',
    `E2E_STACK=${JSON.stringify(stack)}`,
    ...envArgs,
    image,
    'npx',
    'playwright',
    'test',
    ...playwrightArgs,
  ])
  docker(['start', name])
  dockerStreaming(['logs', '-f', name])
  const code = Number(docker(['wait', name]).trim())
  if (!Number.isInteger(code)) throw new Error(`docker wait ${name} did not print an exit code`)
  for (const dir of ['test-results', 'playwright-report']) {
    const copy = dockerResult(['cp', `${name}:/work/${dir}`, join(artifacts, dir)])
    if (copy.code === 0) log(`copied ${dir} to ${join(artifacts, dir)}`)
  }
  const screenshotDir = screenshotDirFromEnv()
  if (screenshotDir !== undefined) {
    mkdirSync(screenshotDir, { recursive: true })
    const copy = dockerResult(['cp', `${name}:${screenshotsInRunner}/.`, screenshotDir])
    if (copy.code === 0) log(`copied the screenshots to ${screenshotDir}`)
    else if (code === 0)
      throw new Error(`no screenshots were copied from ${name}: ${copy.stderr.trim()}`)
  }
  docker(['rm', '-f', '-v', name])
  if (!existsSync(artifacts)) throw new Error('artifact directory vanished')
  return code
}

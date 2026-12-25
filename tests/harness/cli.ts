import { specSetFromEnv } from '../e2e/spec-set.ts'
import { manifest, repoDir, selectedFixtures } from './config.ts'
import { docker, dockerBuildTimeoutMs, log } from './docker.ts'
import { buildImages, seedFixtures } from './fixtures.ts'
import { uiImageTag } from './images.ts'
import { runBrowserTests, screenshotDirFromEnv, screenshotsInRunner } from './runner.ts'
import { down, runIdFromEnv, up } from './stack.ts'

const usage = `usage: node tests/harness/cli.ts <command> [args]

  fixtures [--force] [id...]   build the fixture databases (cached under tests/.cache)
  up [id...]                   start Postgres, executors and the UI for each fixture
  test [-- playwright args]    run the browser and database tests inside the stack
  selftest                     run the sample test with a wrong assertion; it must fail
  down                         remove everything this run started
  e2e [id...] [-- playwright args]
                               fixtures, up, test, selftest, down
  check-latest                 compare the pinned SDK releases with the registries

environment: E2E_RUN_ID (default local), UI_IMAGE (default: build the repo Dockerfile),
FIXTURE_EXECUTORS=run|none, E2E_PG_IMAGE,
PHAROS_SCREENSHOT_DIR (a host directory): runs marketing-screenshots.harness.spec.ts and copies its PNGs there; without it the spec skips,
E2E_SPEC_SET=all|database|independent (default all): which tests run; the tests tagged
@pg-independent are the independent set, every other test is the database set;
the independent set skips the selftest, which needs the v132 fixture and home.ui.spec.ts`

function uiImage(runId: string): string {
  const provided = process.env.UI_IMAGE
  if (provided !== undefined && provided !== '') return provided
  const tag = uiImageTag(runId)
  docker(['build', '-q', '-t', tag, repoDir], undefined, dockerBuildTimeoutMs)
  return tag
}

async function checkLatest(): Promise<void> {
  const py = (await (await fetch('https://pypi.org/pypi/dbos/json')).json()) as {
    info: { version: string }
  }
  const ts = (await (await fetch('https://registry.npmjs.org/@dbos-inc%2fdbos-sdk')).json()) as {
    'dist-tags': { latest: string }
  }
  const newest = manifest.fixtures[manifest.fixtures.length - 1]
  if (newest === undefined) throw new Error('no fixtures in versions.json')
  const stale: string[] = []
  if (py.info.version !== newest.python.sdk)
    stale.push(`python ${newest.python.sdk} -> ${py.info.version}`)
  if (ts['dist-tags'].latest !== newest.typescript.sdk) {
    stale.push(`typescript ${newest.typescript.sdk} -> ${ts['dist-tags'].latest}`)
  }
  if (stale.length > 0)
    throw new Error(`the newest fixture is behind the registries: ${stale.join(', ')}`)
  log(
    `the newest fixture uses the latest releases: python ${py.info.version}, typescript ${ts['dist-tags'].latest}`,
  )
}

function selftest(runId: string): void {
  const code = runBrowserTests(runId, ['--project=ui-v132', 'home.ui.spec.ts', '--reporter=line'], {
    E2E_DELIBERATE_FAILURE: '1',
  })
  if (code === 0)
    throw new Error('selftest: the deliberately wrong assertion passed, so the harness cannot fail')
  log('selftest: the deliberately wrong assertion failed the run, as required')
}

/** The spec set, and the marketing screenshots: the runner writes them to screenshotsInRunner and copies them out. */
function specSetEnv(): Record<string, string> {
  const env: Record<string, string> = { E2E_SPEC_SET: specSetFromEnv(process.env) }
  if (screenshotDirFromEnv() !== undefined) env.PHAROS_SCREENSHOT_DIR = screenshotsInRunner
  return env
}

const [command, ...rest] = process.argv.slice(2)
const runId = runIdFromEnv()
const flagForce = rest.includes('--force')
const dash = rest.indexOf('--')
const playwrightArgs = dash === -1 ? [] : rest.slice(dash + 1)
const ids = rest.slice(0, dash === -1 ? undefined : dash).filter((a) => !a.startsWith('--'))

switch (command) {
  case 'fixtures':
    await seedFixtures(selectedFixtures(ids), flagForce)
    break
  case 'up':
    await up(selectedFixtures(ids), uiImage(runId))
    break
  case 'test':
    process.exitCode = runBrowserTests(runId, playwrightArgs, specSetEnv())
    break
  case 'selftest':
    selftest(runId)
    break
  case 'down':
    down(runId)
    break
  case 'check-latest':
    await checkLatest()
    break
  case 'images':
    await buildImages(selectedFixtures(ids))
    break
  case 'e2e': {
    const set = specSetFromEnv(process.env)
    // A rerun has the run id of the attempt before it, whose containers are left when its machine stopped.
    down(runId)
    try {
      await seedFixtures(selectedFixtures(ids), false)
      await up(selectedFixtures(ids), uiImage(runId))
      const code = runBrowserTests(runId, playwrightArgs, specSetEnv())
      if (code !== 0) process.exitCode = code
      else if (set !== 'independent') selftest(runId)
      else log('selftest: skipped for the independent set; the database set runs it')
    } finally {
      down(runId)
    }
    break
  }
  default:
    process.stderr.write(`${usage}\n`)
    process.exitCode = 2
}

import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { supportedSchemaVersions } from '../src/server/dbos/window.ts'
import type { StackHandle } from '../tests/harness/config.ts'
import { loadMap, type Selection, select } from './select-tests.ts'
import type { Build, Rule, Suite } from './test-command.ts'

const DOCKER = {
  check: 'docker version',
  missing: 'a running Docker (https://docs.docker.com/get-started/get-docker/)',
}
const TIMEOUT = { check: 'command -v timeout', missing: 'GNU timeout (brew install coreutils)' }

/** The servers of the store tests, where the environment names no others. */
const SERVERS: Record<string, string> = {
  STORE_PG_IMAGE:
    'postgres:19.0-alpine@sha256:8b0ff4cdf221f0c53d7fcda681d3b461be725c492cd881c5ec9c0ad25023f188',
  DBOS_PG_IMAGE:
    'postgres:19.0-alpine@sha256:8b0ff4cdf221f0c53d7fcda681d3b461be725c492cd881c5ec9c0ad25023f188',
  OLD_PG_IMAGE:
    'postgres:14.25-alpine@sha256:e7d9e6aac7fe3232f7661da103aebc0ce38b04105b46af5e9edd5ef6bc343f20',
  STORE_PG_MAJOR: '19',
  DBOS_PG_MAJOR: '19',
}

/** What scripts/select-tests.ts says of this one file, as of a pull request that changes nothing else. */
const selected = (file: string, specs: string[] = []): Selection =>
  select('pull_request', [file], loadMap(), specs)

/** The selector starts or skips these whole suites. Their own test files select only themselves. */
const chosenWith = (job: 'store' | 'shell') => (file: string, tests: string[]) =>
  tests.includes(file) || selected(file)[job] === 'none' ? [] : tests

/** A suite of scripts/run-store-tests.sh. With a server named by PHAROS_TEST_PG_URL it runs here instead. */
const withStore = (suite: string) =>
  process.env.PHAROS_TEST_PG_URL
    ? {}
    : {
        requires: [DOCKER, TIMEOUT],
        containers: (run: string) => ({
          start: ['scripts/run-store-tests.sh', run] as [string, string],
          env: { ...SERVERS, ...process.env, STORE_SUITE: suite },
          remove: ['scripts/run-store-tests.sh', '--remove', run] as [string, ...string[]],
        }),
      }

/** A harness stack that never runs, for the list of the specs: their configuration reads the fixtures from it. */
function listedStack(): StackHandle {
  const file = join(import.meta.dirname, '../tests/harness/versions.json')
  const { postgresImage, fixtures } = JSON.parse(readFileSync(file, 'utf8'))
  const url = 'postgres://listed@listed:5432/listed'
  return {
    runId: 'listed',
    postgresImage,
    network: 'listed',
    executors: false,
    uiAdmin: { username: 'listed', password: 'listed' },
    adminUrl: url,
    noAuthUiUrl: 'http://listed.localhost:3000',
    authFixtureId: fixtures[0].id,
    newestSupportedFixtureId: fixtures[0].id,
    supportedSchemaVersions,
    fixtures: fixtures.map((fixture: object) => ({
      ...fixture,
      uiUrl: 'http://listed.localhost:3000',
      readOnlyUrl: url,
      writeUrl: url,
      frozenReadOnlyUrl: url,
      frozenWriteUrl: url,
      storeUrl: url,
    })),
  }
}

export const SUITES: Suite[] = [
  {
    name: 'unit',
    files: ['{src,scripts,tests/contract,tests/acceptance}/**/*.test.ts'],
    config: 'vitest.config.ts',
    afterMerge: true,
    needs: 'nothing',
  },
  {
    name: 'shell',
    files: ['tests/shell/**/*.test.{ts,tsx}'],
    config: 'tests/shell/vitest.config.ts',
    afterMerge: true,
    needs: 'nothing',
  },
  {
    name: 'shell-browser',
    files: ['tests/shell/*.browser.ts'],
    config: 'tests/shell/playwright.config.ts',
    playwright: { PHAROS_STORE_URL: 'postgres://listed@listed:5432/listed' },
    chosenBy: chosenWith('shell'),
    afterMerge: true,
    needs: 'Docker, for Postgres, Chromium and the build',
    requires: [DOCKER],
    containers: (run) => ({
      start: ['scripts/run-shell-browser-tests.sh', run],
      remove: ['scripts/run-shell-browser-tests.sh', '--remove', run],
    }),
  },
  {
    name: 'store',
    files: ['tests/store/**/!(read-contract|write-contract).test.ts'],
    config: 'vitest.store.config.ts',
    afterMerge: true,
    chosenBy: chosenWith('store'),
    needs:
      'Docker and GNU timeout, or the servers that PHAROS_TEST_PG_URL and the others name (README.md)',
    ...withStore('store'),
  },
  {
    name: 'contract',
    files: ['tests/store/{read,write}-contract.test.ts'],
    config: 'vitest.contract.config.ts',
    afterMerge: true,
    chosenBy: chosenWith('store'),
    needs: 'what the suite store needs',
    ...withStore('contract'),
  },
  {
    name: 'e2e',
    files: ['tests/e2e/*.spec.ts'],
    config: 'tests/playwright.config.ts',
    playwright: { E2E_STACK: JSON.stringify(listedStack()) },
    chosenBy: (file, tests) =>
      selected(
        file,
        tests.map((test) => basename(test)),
      ).specs.map((spec) => `tests/e2e/${spec}`),
    afterMerge: true,
    needs:
      'Docker and npm ci --prefix tests; it builds the image of the app, or takes the one that UI_IMAGE names',
    requires: [
      DOCKER,
      { check: 'test -d tests/node_modules', missing: 'its own packages (npm ci --prefix tests)' },
    ],
    containers: (run) => ({
      start: ['node', 'tests/harness/cli.ts', 'e2e', '--'],
      env: { E2E_RUN_ID: process.env.E2E_RUN_ID || `test${run}` },
      remove: ['node', 'tests/harness/cli.ts', 'down'],
    }),
  },
  {
    name: 'acceptance',
    files: ['tests/acceptance/run.sweep.ts'],
    config: 'vitest.acceptance.config.ts',
    needs: 'a Postgres with millions of generated rows and hours of time (docs/acceptance.md)',
    requires: [
      {
        check: 'test -n "$ACCEPT_ADMIN_URL"',
        missing: 'the generated data and the ACCEPT_* variables that name it (docs/acceptance.md)',
      },
    ],
  },
]

/** Files that look like tests and do not run by themselves, with the test file that starts each. */
export const STARTED: Record<string, string> = {}

/** The files of the command's own tests. They name other files only as examples, so the search passes over them. */
export const EXAMPLES = [
  'scripts/test-repo.ts',
  'scripts/test-choice.test.ts',
  'scripts/test-run.test.ts',
  'scripts/test-containers.test.ts',
  'scripts/test-suites.test.ts',
]

export const BUILD: Build = {
  folder: '.output',
  from: ['src/start.ts', 'src/router.tsx', 'src/routes/**', 'src/nitro/*'],
  command: ['npm', 'run', 'build'],
}

/** What neither Vitest, nor the search for quoted paths (test-names.ts), nor the selector can say. */
export const RULES: Rule[] = [
  {
    files: [
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'vite.config.ts',
      'vitest.config.ts',
    ],
    tests: 'everything',
    why: 'every test runs with it',
  },
  {
    files: ['scripts/select-tests.ts', 'scripts/test-map.json'],
    tests: 'everything',
    why: 'they choose the store and browser tests',
  },
  {
    files: ['**/*.md', 'docs/**', 'LICENSE', '.version-lag-holds.json'],
    tests: [],
    why: 'the search finds the documents that a test reads',
  },
  {
    files: ['src/**/*.{ts,tsx}', 'tests/e2e/*.spec.ts'],
    tests: ['scripts/select-tests.test.ts'],
    why: 'it compares the map with every import of the app and every spec',
  },
  {
    files: [
      '{,tests/,tests/shell/}{vitest,playwright}.*config.ts',
      '.gitea/workflows/{ci,store}.yml',
      'tests/harness/versions.json',
      'AGENTS.md',
    ],
    tests: ['scripts/test-suites.test.ts', 'scripts/test-suites.gitea.test.ts'],
    why: 'they compare them with SUITES and with what the command runs, and AGENTS.md names it',
  },
]

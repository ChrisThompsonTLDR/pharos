# Real-database test harness

Browser tests drive the production image against real DBOS system databases that real
Python and TypeScript DBOS applications created in real Postgres containers, using the
read-only and write roles the product documents. Nothing here uses a superuser to read or
write workflow data.

## Run it

One command, from the repository root, needs Docker and Node 24:

```sh
npm ci --prefix tests
npm run test:e2e    # scripts/test --all --suite e2e
```

It builds the fixtures (cached under `tests/.cache`), starts a stack per fixture, runs the
browser and database tests, runs the self-test, and removes everything it started.
`scripts/test tests/e2e/queues.supported.spec.ts` runs single spec files the same way, and
`scripts/test --suite e2e` the ones that your change selects. Both start
`node tests/harness/cli.ts e2e`.

Single steps: `node tests/harness/cli.ts <fixtures|up|test|selftest|down|e2e|check-latest>`.
`E2E_RUN_ID` names a run (default `local`; `scripts/test` gives each run its own), `UI_IMAGE` reuses a built image,
`E2E_UI_PORT=3000` publishes the signed-in UI container of the last fixture on `127.0.0.1:3000` for a browser on the host (read by `up`, which `e2e` also calls; unset by default, so no port is published),
`FIXTURE_EXECUTORS=none` starts fixtures without an executor, and `E2E_PG_IMAGE`
overrides the Postgres image.

## Fixtures

`tests/harness/versions.json` records the Postgres image, the Playwright image and, for
each fixture, the schema version with the Python and TypeScript SDK releases and dates.
Fixtures `v108`, `v125`, `v132`, `v136` and `v142` give system-database schema versions 108, 125, 132, 136 and 142 (v108 is outside the supported window and runs only the unsupported-version checks).
`check-latest` fails when the newest fixture is behind the registries.

The fixture images install from locks, so a rebuild gives the same dependency set: a hashed
`requirements` file per Python SDK release (`fixtures/python/locks/<sdk>.txt`, installed with
`pip --require-hashes`) and a `package.json` with `package-lock.json` per TypeScript SDK release
(`fixtures/ts/locks/<sdk>/`, installed with `npm ci`). After changing an SDK version in
`versions.json`, run `node tests/harness/lock-fixtures.ts` (needs `uv` and `npm`) and commit the
locks.

## Counting fixture workflow

Both fixture apps register `counted_order(order, hold_after_b)`: three steps (`counted_a`, `counted_b`, `counted_c`) that each insert a row in `public.fixture_step_runs` of the fixture database, so a test can count how often a step really ran. With `hold_after_b` true the workflow cancels itself after step b unless a row for its id exists in `public.fixture_release`, so a test gets a genuinely canceled workflow, adds the release row, resumes it through the UI and sees steps a and b not run again. Read the counts through `stack.adminUrl` on the fixture database. `workflow-restart.supported.spec.ts` and `workflow-fork.supported.spec.ts` use it (the fork spec counts runs per workflow id, so a copied step shows as 0 runs under the new id).

## Throwaway Postgres: no durability, in memory

Every Postgres container that is started for a test (`scripts/run-store-tests.sh`, `scripts/run-shell-browser-tests.sh`, `scripts/verify-image.sh`, `tests/harness/postgres.ts`) runs with `fsync=off`, `synchronous_commit=off`, `full_page_writes=off`, `wal_level=minimal`, `max_wal_senders=0` and a bounded WAL, and keeps its data directory on a sized tmpfs (`/var/lib/postgresql` for Postgres 18 and later, `/var/lib/postgresql/data` for 14 to 17), so the speed of the host disk cannot decide whether a test passes. The settings live in `scripts/ci-postgres.sh` and in `tests/harness/postgres.ts`; `scripts/ci-postgres.test.ts` fails when a new throwaway Postgres lacks them. A full tmpfs fails the test loudly with `No space left on device`. The quick start check (`scripts/verify-quick-start.sh`) and the acceptance workflow run a durable Postgres on purpose: they prove what an operator runs.

## Postgres 15 to 19 matrix

The supported Postgres range is proved before a release: the store tests and the harness run once per major, 15 to 19 (exact image tags and digests; Postgres 19 was released on 2026-11-19). `scripts/test` runs Postgres 19 unless the variables below name another. The tests tagged `@pg-independent` do not change with the Postgres version and run once per supported schema (below).

`scripts/test-map.json` maps source paths to the spec files that cover them (a screen's route, its own components directory and its own API route); shared code, migrations, `package.json`, `tests/harness` and every path that no list names select everything. `scripts/select-tests.test.ts` fails on a spec file the map does not name, a directory under `src/` that is listed nowhere, and a screen file that code outside the screen imports. `scripts/test-map.test.ts` fails on a file that skips a job although the code of that job reads it.

- The store tests run with the app store and the DBOS databases on the same version, once per major, and once mixed: the store on 15 and the DBOS databases on 19. Each run also starts a Postgres 14 server, and `postgres-version.test.ts` proves the connection check refuses it. A run states each major (`store_major`, `dbos_major`) separately from the image tag, and `postgres-matrix.test.ts` fails when a server runs another major, so a mislabeled entry cannot pass. Run it by hand with `STORE_PG_IMAGE`, `DBOS_PG_IMAGE`, `OLD_PG_IMAGE` (exact `postgres:<major>.<minor>-alpine@sha256:...` references) and `STORE_PG_MAJOR`, `DBOS_PG_MAJOR`; the same image for the first two runs the store and the DBOS databases on one server. `npm run test:store` against your own servers needs `PHAROS_TEST_PG_URL` (store) and `PHAROS_TEST_DBOS_PG_URL` (DBOS databases) and the other variables the script sets.
- The harness runs on another major with `E2E_PG_IMAGE`: the fixtures are built, restored and tested on that version, so the real DBOS applications create their schema on it. The stack records its image and `postgres-version.harness.spec.ts` checks the server runs that major for the DBOS database and the store alike.
- `E2E_SPEC_SET` picks the tests: `database` (every test without the `@pg-independent` tag; the runs per Postgres version and the run without executors), `independent` (the tagged tests: the axe scan, the narrow-widths sweep and the background-refresh waits) or `all` (the default for a local run, and the only value for `scripts/test`, which fails for a chosen file without a test in the set). The independent set runs once for each supported schema fixture (`node tests/harness/cli.ts e2e v125`, then `v132`) on Postgres 19, and skips the self-test, which needs the v132 fixture and `home.ui.spec.ts`. Tag a test with `{ tag: pgIndependent }` (from `e2e/spec-set.ts`) only when it reads nothing that changes with the Postgres version; add it to `harness/spec-classes.json` with the reason. Every spec file must be in that file, and `scripts/spec-classes.test.ts` fails when the tags and the list differ.

## Get a database at a schema version in your own test

1. `node tests/harness/cli.ts fixtures v125` builds that fixture.
2. `node tests/harness/cli.ts up v125` starts its Postgres, executors and the UI.
3. The stack handle (database, `readOnlyUrl`, `writeUrl`, `storeUrl`, `uiUrl`) is written
   by `tests/harness/stack.ts` and handed to tests as `E2E_STACK`; read it through
   `tests/e2e/support.ts`.

## Contract tests per schema version

`tests/store/read-contract.test.ts` and `write-contract.test.ts` build a real DBOS database at each declared schema version (125 to 142) by applying the DBOS SDK's own migrations (`createRealDbosDatabase` in `tests/store/dbos-schema.ts`), seed it from `read-contract-data.ts`, and run every read under the read-only role and every client action under the write role. They run as their own step of the store workflow (`STORE_SUITE: contract`, as `npm run test:contract` runs them; the rest of the store tests exclude them). The checks that need no database are in `tests/contract/static.test.ts`, part of the unit suite. See "Adding a schema version to the window" in the main README.

## Frozen databases and the admin URL

Executors keep writing to a fixture's live database, so a test that must prove a database did not change, or that revokes grants, uses its frozen copy: `frozenDatabase`, `frozenReadOnlyUrl` and `frozenWriteUrl` in the fixture handle name a copy made right after the restore and before any executor started (`CREATE DATABASE ... TEMPLATE`), with the same roles and grants. The stack handle also carries `adminUrl`, the Postgres superuser, for tests that create roles or databases; they must remove what they create. `connection-check.harness.spec.ts` uses both, and `tests/store/dbos.ts` builds a small DBOS-shaped database for the store tests of the connection check.

## Where the expected grants come from

The tests never restate the grants by hand. `tests/e2e/research/postgres-roles-grants.sql` is a copy of the SQL in the Postgres grants research (branch `research/postgres-roles`, commit `8536d40fe10f33a010f2e500a14d6994d7bdad1d`, `docs/research/postgres-versions-and-role-grants.md`, sections 2.4 and 3.3) with only the role names changed, and `tests/e2e/research/grants.ts` parses it. The store tests, the harness specs and `tests/store/research-grants.test.ts` take their expected tables and privileges from it, so a mistake in `src/server/dbos/grants.ts` cannot also pass the tests. Update the file only by copying a newer commit of the research. The store tests also need a second Postgres cluster (`PHAROS_TEST_OTHER_PG_URL`) and a Postgres 14 server (`PHAROS_TEST_OLD_PG_URL`); `scripts/run-store-tests.sh` starts both.

## Browser projects

`*.ui.spec.ts` files run once per fixture against that fixture's UI. `*.supported.spec.ts` files run once per fixture inside the supported schema window (125 to 142), against a copy of that fixture's frozen database that the spec fills with its own workflows. `*.auth.spec.ts` files
test sign-in, sessions and roles, which do not depend on the schema version, so they run
once, against the newest fixture's UI and one UI started with `insecure-no-auth` against the
same store. Playwright stops a run after 5 failures and the browser step streams its output,
so a broken run ends in minutes with the failing tests in the log.

The UIs are reached as `http://ui-<id>.localhost:3000`: the session cookie is `Secure`, and
Chromium accepts a `Secure` cookie only from HTTPS or a `localhost` name. A host-resolver
rule in `playwright.config.ts` sends each `.localhost` name to the container of the same
name on the Docker network.

## Roles

Roles are created by `tests/harness/roles.ts`: `pharos_ro` (read only), `pharos_rw`
(write) and `pharos_store` (the UI's own store). `roles.harness.spec.ts` proves the
harness connects as these and not as a superuser. Once sign-in exists, a test logs in as
each role through the UI environment built in `tests/harness/ui-env.ts`.

## Executors and the unsupported-executor case

Executors keep running during tests so resumed, forked and enqueued workflows run.
`FIXTURE_EXECUTORS=none node tests/harness/cli.ts up` starts the fixture without one, so a
workflow stays enqueued under the `unsupported-executor-version` application version.

## OIDC provider

`tests/store/oidc.test.ts` signs in against a real Dex container (`tests/store/oidc/dex.yaml`,
started by `scripts/run-store-tests.sh`). A small proxy in the test process
(`tests/store/oidc/provider.ts`) sits in front of Dex at the issuer address, so the tests can
also have the token answer delayed or its signature changed, or go away, as a real provider
failure would.

## Not here

The 10 million row runs are not part of this harness; see [docs/acceptance.md](../docs/acceptance.md).

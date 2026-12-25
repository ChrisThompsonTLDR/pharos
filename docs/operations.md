# Operating Pharos

This guide is for the person who runs the app. The commands to get started are in the README's quick start. `scripts/docs.test.ts` checks the settings, version windows, numeric limits, grants, index definitions and example files against the code; the sections on roles, sign-in modes and what the app never does are tied to named tests in "How these claims are checked" at the end.

## Requirements and supported versions

| What | Supported | Where it is enforced |
| ---- | --------- | -------------------- |
| DBOS system schema version (the number in `dbos.dbos_migrations`) | 125 to 142 for reads; 126 to 142 for actions, except 134, 135, 137 and 138 | `src/server/dbos/window.ts`; a database outside the window reports `unsupported schema version N (supported 125 to 142)` and nothing else runs against it. Actions are refused on schema 125 and on the four versions no stable DBOS release ends at, which a database passes through during an upgrade (`src/server/actions/clientVersions.ts`; see "Actions" in the README). |
| Postgres of a DBOS database | 15 to 19 | The connection check refuses any other major with its version and the range. |
| Postgres of the app's own store | 15 to 19 | Not checked at run time. The store tests run on Postgres 15, 16, 17, 18 and 19 and on a mixed pair (the store on 15 and the DBOS databases on 19) before a release. |
| Node.js in the image | 26 (`node:26-slim`, pinned by digest in the `Dockerfile`) | The image carries its own Node; building from source needs Node 26.13.1 or newer (`engines` in `package.json`). |

The supported windows widen only after a version has been run against a real database. In DBOS releases that is TypeScript 5.4.0 to 5.9.0 and Python 3.4.0 to 3.9.0 for reads, and TypeScript 5.5.0 to 5.9.0 and Python 3.5.0 to 3.9.0 for actions. A DBOS application whose schema is newer than 142 is refused until the app is updated.

## Running the container

The image listens on plain HTTP on port 3000 (`PORT`, default 3000 in the image) and runs as the unprivileged `node` user. TLS belongs to your reverse proxy ([reverse-proxy.md](reverse-proxy.md)).

- Minimal run, with the store's URL and the encryption key as files (Docker secrets or a mounted file):

  ```sh
  docker build -t pharos .
  docker run -d --name pharos -p 127.0.0.1:3000:3000 \
    -v "$PWD/secrets/store_url:/run/secrets/store_url:ro" \
    -v "$PWD/secrets/encryption_key:/run/secrets/encryption_key:ro" \
    -v "$PWD/secrets/admin_password:/run/secrets/admin_password:ro" \
    -e PHAROS_AUTH_MODE=local \
    -e PHAROS_STORE_URL_FILE=/run/secrets/store_url \
    -e PHAROS_ENCRYPTION_KEY_FILE=/run/secrets/encryption_key \
    -e PHAROS_ADMIN_USERNAME=admin \
    -e PHAROS_ADMIN_PASSWORD_FILE=/run/secrets/admin_password \
    pharos
  ```

  The URL in `store_url` must be reachable from the container, and the secret files must be readable by the `node` user (for example mode 644 inside a directory only you can enter).

- Every secret setting (`PHAROS_STORE_URL`, `PHAROS_ENCRYPTION_KEY`, `PHAROS_ADMIN_PASSWORD`, `PHAROS_OIDC_CLIENT_SECRET`) has a `_FILE` form. A file is read once at start and its surrounding whitespace is trimmed; an unreadable or empty file, or setting both forms, stops the start with a message naming the setting. The full list of settings is the Configuration table in the README.
- A missing or invalid required setting makes the process exit with status 1 and a message that names the setting. Nothing falls back to a default for a required value.
- The app migrates its own store on start (see "Store migrations" in the README). It never migrates or alters a DBOS database.
- **Health route.** `GET /health` answers `200 {"status":"ok","version":"<release version>"}` once start-up has finished (the store is open, its migrations are applied and, with `local` sign-in, the first admin exists) and `503 {"status":"starting","version":"<release version>"}` before. The version is the release the image was built for (see [releases.md](releases.md)); an image built from an untagged commit reports `0.0.0`. It needs no sign-in and its reply is never cached. The image's `HEALTHCHECK` calls it every 10 seconds.
- The store must be reachable when the app starts; the compose example waits for the database's health check first.

## The compose example

`compose.example.yaml` runs the app and a Postgres 19 for its own store. It reads these variables from the environment or from a `.env` file next to it:

| Variable | Meaning |
| -------- | ------- |
| `PHAROS_SECRET_DB_PASSWORD`, `PHAROS_SECRET_STORE_URL`, `PHAROS_SECRET_ENCRYPTION_KEY`, `PHAROS_SECRET_ADMIN_PASSWORD` | The four secrets. Required: Compose stops with an error when one is missing. Each is mounted in its container as `/run/secrets/<name>`, and the app reads it through its `_FILE` setting. Nothing is bind-mounted from the host. |
| `PHAROS_IMAGE` | The app image. Default `pharos:local`, which Compose builds from this repository's `Dockerfile` when it does not exist yet. Set it to run an image you built or pulled yourself. |
| `PHAROS_PUBLISH` | The host address and port the app is published on. Default `127.0.0.1:3000`, so only this machine can reach it. Set `0.0.0.0:3000` to publish on every interface (only behind TLS). |
| `PHAROS_PROXY_PUBLISH` | The same for the proxy overlay, default `127.0.0.1:8080`. |

### Running a release without a build

Every release is published as an image to the GitHub container registry, tagged with its full version and its minor version: `ghcr.io/christhompsontldr/pharos:<version>` (the tag `v1.2.3` without the `v`) and `ghcr.io/christhompsontldr/pharos:<major>.<minor>` (for example `1.2`, which moves to the newest patch release). The versions are listed at <https://github.com/christhompsontldr/pharos/releases>. There is no `latest` tag: name the release you run. The image is built for `linux/amd64`; on another processor, build it from the source. Set `PHAROS_IMAGE`, with a version from that list in place of `<version>`, and start the compose example; Compose pulls the image and does not build:

```sh
export PHAROS_IMAGE='ghcr.io/christhompsontldr/pharos:<version>'
docker compose -f compose.example.yaml up -d --wait --wait-timeout 300
```

Pulling the image needs no account. `GET /health` reports the version the image was built for. The licenses of the packages in the image are in `/app/.output/THIRD-PARTY-NOTICES.txt`.

All three services have `mem_limit` and `memswap_limit` of 512 MB (128 MB for the proxy). The store volume is `store-data`; `docker compose down --volumes` deletes it. The store volume is mounted at `/var/lib/postgresql`, the path the official Postgres 18 and newer images want (their `PGDATA` is version specific, `/var/lib/postgresql/19/docker` for 19). If you change the image to 15, 16 or 17, mount the volume at `/var/lib/postgresql/data` instead, and do not move a volume between the two layouts. Do not recreate the volume without recreating `.env`: the database keeps the password it was created with.

## Sign-in modes

`PHAROS_AUTH_MODE` is required. The app does not start without one, so a fresh install is never an open admin panel.

| Mode | What it does |
| ---- | ------------ |
| `local` | Username and password accounts kept in the store (Argon2id hashes). A store with no users needs `PHAROS_ADMIN_USERNAME` and `PHAROS_ADMIN_PASSWORD` or `PHAROS_ADMIN_PASSWORD_FILE` (at least 12 characters) to create the first admin; the app refuses to start without them. No password is generated or logged. |
| `oidc` | Any standards-based OpenID Connect provider through the authorization code flow with PKCE. Local accounts are off. A person who signs in for the first time becomes a `viewer`; `PHAROS_OIDC_ADMIN_SUBJECTS` names the provider `sub` values that become admins when first created. Needs `PHAROS_OIDC_ISSUER`, `PHAROS_OIDC_CLIENT_ID`, `PHAROS_OIDC_CLIENT_SECRET` and `PHAROS_OIDC_REDIRECT_URL`. |
| `insecure-no-auth` | For trials on your own machine only. There is no sign-in; every request acts as `anonymous` with the admin role, every screen shows a banner, and there is no CSRF token (a same-origin check on every write still applies). It listens on `127.0.0.1` and answers only loopback host names unless told otherwise (see "Security" below). Never expose it. |

Sessions expire after `PHAROS_SESSION_IDLE_TIMEOUT_HOURS` (8 by default) of inactivity and `PHAROS_SESSION_MAX_HOURS` (168, 7 days, by default) after sign-in however often they are used. The session cookie is `Secure`, `HttpOnly` and `SameSite=Lax`, so serve the app over HTTPS or open it at `http://localhost`; on another plain-HTTP address the browser drops the cookie and sign-in cannot work. The details are in the README's "Sign-in and roles".

## Roles and what each can do

The three roles are fixed and enforced on the server (`src/server/auth/policy.ts`). A role is the app's own; Postgres roles are separate (see [database-roles.md](database-roles.md)).

| Role | Can |
| ---- | --- |
| `viewer` | Read every screen: workflows, detail, steps, payloads (as described under "What the app never does"), events and streams, related workflows, queues, schedules, executors, overview. Switch the active connection. |
| `operator` | Everything a viewer can, plus cancel, resume, fork, rewind, enqueue a workflow (from the Enqueue button or from a queue's row) and send a message, bulk cancel and bulk resume, and pause, resume, trigger and backfill schedules. |
| `admin` | Everything, plus delete workflows (one, or bulk delete), register and delete queues, delete, edit and create schedules, manage connections and users, and read the audit log. |

In `insecure-no-auth` mode every caller is an admin.

## Connections and the connection check

An admin adds a DBOS database at `/connections` with a write URL and, optionally, a separate read-only URL. With one URL it is used for both, and the screen says so.

- **The check** runs before a connection is saved and when an admin presses Check. It connects with each URL, reads the Postgres version and the DBOS schema version, and compares the credential's privileges with the grants in [database-roles.md](database-roles.md) through the catalog functions `has_schema_privilege` and `has_table_privilege`. It writes nothing: every statement runs in a read-only transaction. A failed check refuses the save and names each failure: `unreachable`, `unsupported-postgres-version`, `unsupported-schema-version`, `schema-missing`, `table-missing`, `missing-privilege`, `excess-privilege`, `different-database`, `check-failed`. A failure never contains a connection string, a host or a port.
- **Encryption in transit.** A connection URL without `sslmode`, or with `sslmode=disable`, connects in plaintext, and the connections screen says "This connection is not encrypted". Use `sslmode=verify-full` (node-postgres treats `prefer`, `require` and `verify-ca` like `verify-full`; `no-verify` skips verification).
- **The check tells an admin which hosts the server reaches.** A failure says whether nothing is listening at the host and port, the server could not be reached (timed out or no route), the server closed the connection, the host name could not be resolved, or TLS failed. Those words make a bad URL fixable, and they also let an admin probe, from the server's network position, which internal hosts and ports answer. Only admins can run a check; run the app on a network where that is acceptable.
- **Excess privileges are refused too**: a superuser, ownership of the `dbos` schema or of a `dbos` table, `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE` on the read-only URL, `TRUNCATE` on the write URL, or an explicit `EXECUTE` on a `dbos` function.
- **The index catalog** is read when a connection is saved; a catalog that cannot be read refuses the save with "index catalog unreadable".
- Connection strings are encrypted in the store with AES-256-GCM under `PHAROS_ENCRYPTION_KEY` and never leave the server; the edit screen shows each one masked, with the password and every query value replaced. See "Connections" in the README, including what to do to change the key.

## Queues

`/queues` (any role) lists every queue with its stored configuration and its live depth, refreshed every `PHAROS_POLL_OVERVIEW_SECONDS`.

- **Configuration** comes from `dbos.queues`: concurrency, worker concurrency, polling interval, rate limit, partitioning and the application the queue is bound to ("not bound" when none). The first 1,000 queues by name are read.
- **Depth** counts the `ENQUEUED` and `PENDING` workflows on each queue, read from a scan of the first 100,000 such rows. When the scan reaches that cap every count is marked `+` and the page says each is a lower bound. Finished workflows are never read.
- **Not registered** marks a queue that has active workflows but no row in `dbos.queues` (the internal queue, or a name nobody registered); the app invents no settings for it. **Settings not loaded** marks a queue whose row the app could not look up (only with more than 1,000 stored queues); it is never called unregistered.
- **Register** (admin) stores a queue through the DBOS client with the limits you enter. The app checks the name (1 to 256 characters, not only spaces, no control characters, never starting with `_dbos_`, the prefix DBOS keeps for its own queues) and every limit before the client runs. A name that already exists with different settings is refused, not overwritten.
- **Delete** (admin) removes only the queue's row. The confirmation shows how many workflows wait on it (enqueued plus pending, up to 10,000, then "more than 10,000"). Its workflows stay, and the enqueued ones wait until a queue with that name is registered again.
- **Enqueue** (operator) from a queue's row opens the Enqueue form with the queue filled in. It is refused for `_dbos_` queues.
- Every queue action needs DBOS schema 126 or newer and is disabled with the reason below that; reading queues works on every supported schema, 125 to 142. Each action is audited before and after it runs.

## Schedule actions

`/schedules` (any role) lists every schedule, including ones a Python application created. The actions need DBOS schema 126 or newer, and each is audited before and after it runs.

| Action | Role | Applies to |
| ------ | ---- | ---------- |
| Pause, Resume | operator | Every schedule, whatever application owns it (Pause only to an active one, Resume only to a paused one) |
| Delete | admin | Every schedule |
| Trigger, Backfill | operator | TypeScript schedules |
| Edit, Create | admin | TypeScript schedules |

- **TypeScript only, decided from stored data.** Trigger, backfill, edit and create write the TypeScript default format, which a Python application cannot run. The app allows them only when the schedule's stored context is in that format, it has an owning application, and that application's recorded workflows (the latest 5,000) show only TypeScript. Create applies the same test to the application the admin names. A Python or unclear case is refused with the reason; the app never guesses. Pause, resume and delete still work.
- **Backfill** enqueues one run per cron tick between a start and an end, counted so the confirmation shows the exact number: at most 1,000 runs over at most 366 days, and the end cannot be in the future. A schedule that stores no time zone is refused (an admin can set one with Edit).
- **Trigger** is idempotent by request id: a confirmation that was already used is refused, because DBOS gives a trigger no key and a second trigger would start a second run. Check the workflow list before you repeat a trigger whose outcome is unknown.
- Edit sends only the fields that changed, and the stored context is never shown or logged.

## Bulk actions

The workflow list has a checkbox on each row, "Select all N loaded" and, once every loaded row is selected, "Select every workflow matching the current filters". Bulk cancel and bulk resume are for operators, bulk delete is for admins; each is disabled with its reason for any other role and on a DBOS schema older than 126. A bulk action needs no database privilege beyond the ones the single actions already need (the write and read grants in [database-roles.md](database-roles.md) cover cancel, resume and delete), because it makes the same `DBOSClient` calls one workflow at a time.

- **Selection.** Selected rows are sent as ids. "Every workflow matching the current filters" is sent as the filter itself (range, filters and search), never as ids: the server resolves it. Sorting does not apply.
- **Exact counts.** The confirmation counts only the workflows the action applies to and states how many are skipped because it does not apply to their state, with the reasons. Skipped workflows are listed after the run and are not errors. The server acts on exactly the workflows counted at confirmation; the confirmation is kept for 15 minutes, at most 3 per person. At start the filter is run again: a workflow that no longer matches is skipped, and one that newly matches is not touched. The state of each group of 20 workflows is read again right before their calls, and one whose state changed since the confirmation is skipped and reported.
- **Cap.** `PHAROS_BULK_CAP` (10,000 by default) is the most distinct workflows one bulk action may change. A larger selection, or a filter that matches more, is refused with a message to narrow the filter; it is never cut down. A filter on a column without an index covers only the newest 50,000 workflows of the range, the same workflows the list shows, and the confirmation says so.
- **Typed count.** Cancel and delete need the number of affected workflows typed (digits; commas and spaces are ignored). Resume does not.
- **Batches.** The server runs 100 workflows per batch, one DBOS call per workflow, and the screen polls the run once a second. The run id is in the page address, so a reload keeps the display. The screen states done, remaining, failed and skipped, with failures listed with their reasons (the first 500 of each list; the audit log has all of them). One run at a time per app instance.
- **Stop.** "Stop the run" ends the run before the next call: the call in progress finishes, and the workflows that did not run are reported as such. Only the person who started a run, or an admin, can stop it.
- **Deadline.** One batch may take `PHAROS_ACTION_TIMEOUT_SECONDS` per workflow, at most 10 minutes. Past it the run stops, the call in progress is recorded as outcome unknown (`attempted`) and the rest of the batch is not attempted.
- **Audit.** One summary entry before anything runs (action `bulk-cancel`, `bulk-resume` or `bulk-delete`, outcome `attempted`, listing every workflow the run is to change), one detail entry per selected workflow (`succeeded`, `failed`, `skipped`, or `attempted` for the one in doubt), written after each batch, and one closing entry (`bulk-<action>-finished`) with the counts and how the run ended. A run stays running until its last audit entries are written. A failure to write a detail entry stops the run; a failure to write the not-run entries or the closing entry ends it in the state "ended, but its audit entries could not be written"; a failure before it starts means nothing is changed.
- **Restart.** Run state is in memory. If the app restarts during a run, the run ends with it, the screen says the run is unknown and the closing entry is absent, which marks it as interrupted. The summary entry lists every workflow the run was to change; one without a detail entry has no recorded outcome, so check its state. A crash in the middle of a batch can leave up to one batch (100 workflows) changed with no detail entry.
- **Time.** A run takes time in proportion to its number of workflows: each costs one DBOS call and one audit entry, and the audit entries are written one after another because each extends the hash chain.

## Limits that keep your database safe

The app always bounds what it asks a DBOS database. Every statement runs read-only under a statement timeout (`PHAROS_STATEMENT_TIMEOUT_SECONDS`, 10 by default) through a pool of at most `PHAROS_POOL_SIZE` connections (5 by default) per database. A query that times out says so and suggests a narrower range; it is never retried and never shows a partial result.

| Limit | Value | What lifts it |
| ----- | ----- | ------------- |
| Time range of every list, count and aggregate | Presets of 1 hour, 24 hours (the default) and 7 days, or a custom range. | Not lifted; every screen sends a range. |
| **Filter bounded to the newest 50,000 workflows** (`PHAROS_SCAN_ROWS`) for a filter on workflow name, executor, application version or user | The newest 50,000 workflows of the range (the notice, the total, the bulk confirmation and the facet note name the time the bound reaches back to), read as one set and filtered; the count is skipped when the first page is not full. Applied by the server, shown in a notice naming the column and the recipe that lifts it; no range is disabled | A matching index: `(column, created_at)` for the four columns. [index-recipes.md](index-recipes.md) lists the definitions the app recognizes. A filter on application name is always limited; it has no index recipe. Filters on status and queue are not bounded (their indexes are partial and cannot be told from a rare value), and the statement timeout bounds them instead. |
| **Overview panels bounded to the newest 50,000 workflows** (`PHAROS_SCAN_ROWS`) | The counts, rates, queue wait and duration panels read the newest 50,000 workflows of their range, so a range of 24 hours to 365 days costs the same as one of 50,000 rows. The panel says in words how far back those rows reach when the range held more; the figures are exact when it did not. The oldest enqueued workflow is not bounded. | A narrower range. No index is needed: the bound uses the `created_at` index the DBOS SDK creates. |
| **Prefix search bounded to the newest 50,000 workflows** (search by the start of a name or an id) | The newest 50,000 workflows of the range, applied by the server, shown in a notice that names the two indexes. A complete workflow id that passes the filters is looked up by primary key first and found at any range, beside the other prefix matches | The two `text_pattern_ops` indexes, one on the name and the creation time and one on the workflow id (see [index-recipes.md](index-recipes.md)). |
| **`work_mem` of the facet read** (`PHAROS_FACET_WORK_MEM_MB`, 64 MB by default, 4 to 1024) | `SET LOCAL work_mem` applies to the facet transaction only and is set on the monitored DBOS Postgres server, not on the app, the store or the proxy. Each plan node may use that much memory and hash nodes up to twice that (the default `hash_mem_multiplier` is 2); the facet statement runs one sort and one hash aggregate over the counted rows, so a facet backend peaks at about 8 to 12 MB at the default `PHAROS_SCAN_ROWS` of 50,000 (about 150 to 200 bytes per counted row, so `work_mem` should be about the bound times 200 bytes: 10 MB for 50,000 rows, 50 MB for 50,000, 200 MB for 1,000,000; this is an estimate, not a measurement), and the server holds at most one such backend per pool connection (`PHAROS_POOL_SIZE`, less one for the facet limiter) per running app instance. A set of rows larger than the setting (very long workflow names) still spills to disk. Lower `PHAROS_FACET_WORK_MEM_MB` (4 to 1024) when the monitored server is small or you run several instances. | Lower the setting, or give the monitored server memory. |
| Contains-search inside a name | The last 1 hour | The trigram index on the name (see [index-recipes.md](index-recipes.md)), for a text with at least 3 letters (a to z) or digits in a row. Otherwise the API refuses a longer range with 400 and says which of the two is missing. |
| Rows in one list page | 50 (keyset paging, never an offset) | Press "Load more". |
| Total shown beside a list | Exact up to 10,000, then `10,000+` | Not lifted. |
| Facet counts | The facets count only the newest 50,000 workflows of the range, with the filters applied to those rows, and say "approximate" in words past that, and that older matches are not counted when the filters match fewer of the counted workflows than the list holds; the application names in the header come from the newest 500,000; each facet shows its 20 largest values (up to 500 with "Show more"); a single count above 10,000 shows `10,000+` | A narrower range. |
| Sorting by a column other than creation time | Inside the newest `PHAROS_SORT_CAP` matching workflows (10,000 by default, at most 100,000) | Raise the setting, up to 100,000. |
| **Sorting by step count** | Inside the newest 1,000 matching workflows (or `PHAROS_SORT_CAP` when that is lower), because it counts the steps of every workflow it orders | Not lifted; narrow the range or add a filter. |
| Steps, events, notifications and related workflows | Pages of 200. On the events and notifications tab the text of the values of one page is sent only until it reaches 1 MiB; later values show their size and a Load button | Press "Load more" or "Load". |
| Payloads and values shown inline | At most 256 KiB (262,144 bytes) | A larger payload shows its size and a Load button; the app refuses to send one over 16 MiB. |
| Schedules listed | The first 1,000 by name | Not lifted. |
| Queues listed | The first 1,000 by name | Not lifted. |
| Queue depth | A scan of the first 100,000 enqueued and pending rows; counts are marked `+` past it | Not lifted. |
| Workflows counted before a queue is deleted | Up to 10,000, then "more than 10,000" | Not lifted. |
| Runs in one schedule backfill | 1,000 runs and 366 days | Not lifted. |
| Workflows sampled to decide an application's language | The latest 5,000 | Not lifted. |
| Queue name | 1 to 256 characters to register or enqueue; a stored name up to 1,024 characters can be deleted | Not lifted. |
| Executors view | Executor ids seen on workflows created or started in the last hour, at most the newest 10,000 | Not lifted. |
| Counted confirmations of cancel and delete with children | At most 10,000 workflows in a counted set | Not lifted. |
| Arguments of an enqueue, and a message to send | At most 1,048,576 characters of JSON | Not lifted. |
| Workflows in one bulk action | `PHAROS_BULK_CAP` (10,000 by default); a larger selection is refused, never cut down | Raise the setting. |
| One action's call to the DBOS client | `PHAROS_ACTION_TIMEOUT_SECONDS` (30 by default); past it the action is reported and audited as failed with the outcome unknown | Raise the setting. |

The screens poll: the list every `PHAROS_POLL_LIST_SECONDS` (5), a running workflow's detail every `PHAROS_POLL_DETAIL_SECONDS` (2) and the overview, facets, schedules and executors every `PHAROS_POLL_OVERVIEW_SECONDS` (30). Polling pauses while the browser tab is hidden. There is no streaming route.

## Backups of the app's own store

The store holds the local users and their password hashes, sessions, the audit log, the connection definitions (encrypted) and each user's active connection. It does not hold anything from your DBOS databases, which you back up as you do today.

- Back up the store database with `pg_dump`. With the compose example:

  ```sh
  docker compose -f compose.example.yaml exec -T db pg_dump -U pharos -d pharos --format=custom > pharos-store.dump
  ```

- Keep `PHAROS_ENCRYPTION_KEY` with your other secrets, apart from the dump. A restored store with a different key keeps every connection in the list but cannot use any of them until an admin enters its URLs again.
- Restore into an empty database with `pg_restore`. Which release a restore goes back to, and why an upgrade needs this backup first, is in [releases.md](releases.md). Restoring was not run for this documentation. The audit log is chained (see "Audit log screen" in the README): after a restore, open the Audit log screen and read the chain status, which says "Chain intact through entry #N" or names the entry where it breaks.
- Keep the app's start-up log lines `audit chain intact through entry #N; ... head hash <64 hex>` somewhere the database owner cannot reach; they are what shows a log that was cut or rebuilt.
- The example compose file creates the store with the Postgres image's bootstrap user, which is a superuser. For a deployment that holds real audit history use a non-superuser role that owns the store database: the migration that makes the audit log append-only revokes `UPDATE`, `DELETE` and `TRUNCATE` from the role the app runs as, which a superuser ignores. To make the audit log tamper-proof, not only tamper-evident, give the app a second role with `PHAROS_STORE_MIGRATE_URL`; the setup is under "A separate migrator role" in the README.

## What the app will never do

- **Alter or migrate a DBOS database.** Every read runs in a `BEGIN READ ONLY` transaction and each statement is checked before it is sent; a test (`scripts/dbos-sql-guard.test.ts`, run by `npm test`) fails the build when the DBOS modules hold a statement that changes anything. The only writes to a DBOS database are the supported `DBOSClient` calls (cancel, resume, fork, rewind, delete, enqueue, send, register and delete a queue, and the schedule calls), and the connection check refuses a credential that holds more privilege than the grants require.
- **Evaluate a pickle payload.** A Python pickle input, output, error, event or message is shown as "pickled, not decoded" with its size; its text is not even read from the database for a page, and nothing decodes or evaluates it. Payload text renders only as escaped text.
- **Show a connection string back.** Connection strings are encrypted at rest and never leave the server; the edit screen shows them masked and lets an admin replace them. Failure messages carry no host, port or password, and audit parameters are checked against secrets before they are written.

## Security

The pre-release security review, with its threat model, every finding and its status, and what it did and did not test, is [security-review.md](security-review.md). It is a code and configuration review, not a penetration test. What it changed for operators:

- Every page and API answer carries `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` and, unless a route sets its own, `Cache-Control: no-store`. The static files under `/assets` (served by Nitro before the app's middleware) and Nitro's own error page for an unhandled exception do not. Every page also carries a `Content-Security-Policy-Report-Only` header with a per-response nonce: it blocks nothing, and a violation shows in the browser console. It is enforced after a release with no reports.
- A request body may be at most 64 KiB on the sign-in routes and 16 MiB elsewhere. A declared `Content-Length` above that is refused with 413 before anything is read, and the bytes are counted as they arrive, so a chunked or HTTP/2 body without a length is stopped at the limit too. A `Content-Length` that is not a number is refused with 400.
- The timeouts and poll intervals are at most 2,147,483 seconds, the session idle timeout at most 87,600 hours, `PHAROS_BULK_CAP` at most 100,000, `PHAROS_SCAN_ROWS` at most 1,000,000 and `PHAROS_FACET_WORK_MEM_MB` at most 1,024. The scan maximum is reasoned, not measured: beyond 1,000,000 rows the 10 second statement timeout and the `work_mem` the facet read would need (about 200 bytes per row, so 1 GB at 5,000,000 rows, past the 1,024 MB setting maximum) would very likely make a 10 million row database unusable, so a larger value is refused.
- In `insecure-no-auth` the server listens on `127.0.0.1` only when `HOST` is unset, refuses to start on an address other machines can reach unless `PHAROS_NO_AUTH_LISTEN_ALL=true` (for a container whose published port you control), and answers only requests whose `Host` is a loopback name (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`) or listed in `PHAROS_ALLOWED_HOSTS`, so a DNS-rebinding page cannot reach it. In the other modes `PHAROS_ALLOWED_HOSTS` is optional; once set, only those names and loopback names are answered.
- The nginx example limits sign-in attempts per client address (`limit_req`), because the app throttles local sign-in per username (5 failures in 15 minutes, then 429 with `Retry-After`, the wait doubling to 15 minutes) and caps concurrent password checks at 2 (503 above that), but has no per-client limit.

## Upgrading from dbos-ui

The project was renamed Pharos, and every `DBOS_UI_` environment variable now starts with `PHAROS_`. This is a breaking change with no fallback: the server reads only the new names, and if any variable that starts with `DBOS_UI_` is set it stops at start-up with exit code 1 and a message that names that variable (never its value) and the name to use instead. Rename the variables in your compose file, orchestrator or `.env` file before you deploy the new image. Compose secret names (`DBOS_UI_SECRET_*`), the compose variables for the image and published ports, and the variables the test scripts read are renamed the same way. Names, values, defaults and the `_FILE` forms are otherwise unchanged.

The session cookie has a new name too, so everyone signs in once more after the upgrade. The app works with whatever database, role and index names you already have: they come from your own URLs, and an index is recognized by its columns. Nothing in a store or a DBOS database has to be renamed.

### Keeping the data of the old compose example

The compose example used the project name `dbos-ui`, so its data is in the volume `dbos-ui_store-data`, with `dbosui` as the database and its user. The example now uses `pharos` for all of them, and without the steps below it starts with a new, empty volume `pharos_store-data`. To keep the data:

1. Back up the store while the old version runs: `docker compose -p dbos-ui -f compose.example.yaml exec -T db pg_dump -U dbosui -d dbosui --format=custom > pharos-store.dump`.
2. In `.env`, rename the variables as in the table below and add the line `COMPOSE_PROJECT_NAME=dbos-ui`. Leave every value as it is, so `PHAROS_SECRET_STORE_URL` still names `dbosui`.
3. Fetch the new compose files and run `docker compose -f compose.example.yaml up -d --wait --wait-timeout 300`. Compose takes the project name from `.env`, replaces the old containers and mounts the old volume again. Postgres reads the user and database names of the compose file only when it creates a volume, so the old ones stay.

Keep that line in `.env`, and use `-U dbosui -d dbosui` in the backup command above. The health check of the database asks for the new user name, which this volume does not have; it still passes, and the Postgres log has a line about it at every check. If you already started the new example without the line, your data is still in the old volume: run `docker compose -p pharos -f compose.example.yaml down`, then follow the steps from 2. Do not use `--volumes` on the project `dbos-ui`, which deletes the old volume.

### Renamed environment variables

| Old name | New name |
| --- | --- |
| `DBOS_UI_ACTION_TIMEOUT_SECONDS` | `PHAROS_ACTION_TIMEOUT_SECONDS` |
| `DBOS_UI_ADMIN_PASSWORD` | `PHAROS_ADMIN_PASSWORD` |
| `DBOS_UI_ADMIN_PASSWORD_FILE` | `PHAROS_ADMIN_PASSWORD_FILE` |
| `DBOS_UI_ADMIN_USERNAME` | `PHAROS_ADMIN_USERNAME` |
| `DBOS_UI_ALLOWED_HOSTS` | `PHAROS_ALLOWED_HOSTS` |
| `DBOS_UI_AUTH_MODE` | `PHAROS_AUTH_MODE` |
| `DBOS_UI_BULK_CAP` | `PHAROS_BULK_CAP` |
| `DBOS_UI_ENCRYPTION_KEY` | `PHAROS_ENCRYPTION_KEY` |
| `DBOS_UI_ENCRYPTION_KEY_FILE` | `PHAROS_ENCRYPTION_KEY_FILE` |
| `DBOS_UI_FACET_WORK_MEM_MB` | `PHAROS_FACET_WORK_MEM_MB` |
| `DBOS_UI_IMAGE` | `PHAROS_IMAGE` |
| `DBOS_UI_INDEX_RECHECK_SECONDS` | `PHAROS_INDEX_RECHECK_SECONDS` |
| `DBOS_UI_NO_AUTH_LISTEN_ALL` | `PHAROS_NO_AUTH_LISTEN_ALL` |
| `DBOS_UI_OIDC_ADMIN_SUBJECTS` | `PHAROS_OIDC_ADMIN_SUBJECTS` |
| `DBOS_UI_OIDC_ALLOW_INSECURE_HTTP` | `PHAROS_OIDC_ALLOW_INSECURE_HTTP` |
| `DBOS_UI_OIDC_CLIENT_ID` | `PHAROS_OIDC_CLIENT_ID` |
| `DBOS_UI_OIDC_CLIENT_SECRET` | `PHAROS_OIDC_CLIENT_SECRET` |
| `DBOS_UI_OIDC_CLIENT_SECRET_FILE` | `PHAROS_OIDC_CLIENT_SECRET_FILE` |
| `DBOS_UI_OIDC_ISSUER` | `PHAROS_OIDC_ISSUER` |
| `DBOS_UI_OIDC_REDIRECT_URL` | `PHAROS_OIDC_REDIRECT_URL` |
| `DBOS_UI_POLL_DETAIL_SECONDS` | `PHAROS_POLL_DETAIL_SECONDS` |
| `DBOS_UI_POLL_LIST_SECONDS` | `PHAROS_POLL_LIST_SECONDS` |
| `DBOS_UI_POLL_OVERVIEW_SECONDS` | `PHAROS_POLL_OVERVIEW_SECONDS` |
| `DBOS_UI_POOL_SIZE` | `PHAROS_POOL_SIZE` |
| `DBOS_UI_PROXY_PUBLISH` | `PHAROS_PROXY_PUBLISH` |
| `DBOS_UI_PUBLISH` | `PHAROS_PUBLISH` |
| `DBOS_UI_SCAN_ROWS` | `PHAROS_SCAN_ROWS` |
| `DBOS_UI_SECRET_ADMIN_PASSWORD` | `PHAROS_SECRET_ADMIN_PASSWORD` |
| `DBOS_UI_SECRET_DB_PASSWORD` | `PHAROS_SECRET_DB_PASSWORD` |
| `DBOS_UI_SECRET_ENCRYPTION_KEY` | `PHAROS_SECRET_ENCRYPTION_KEY` |
| `DBOS_UI_SECRET_STORE_URL` | `PHAROS_SECRET_STORE_URL` |
| `DBOS_UI_SESSION_IDLE_TIMEOUT_HOURS` | `PHAROS_SESSION_IDLE_TIMEOUT_HOURS` |
| `DBOS_UI_SESSION_MAX_HOURS` | `PHAROS_SESSION_MAX_HOURS` |
| `DBOS_UI_SORT_CAP` | `PHAROS_SORT_CAP` |
| `DBOS_UI_SSL_ROOT_CERT_DIR` | `PHAROS_SSL_ROOT_CERT_DIR` |
| `DBOS_UI_STATEMENT_TIMEOUT_SECONDS` | `PHAROS_STATEMENT_TIMEOUT_SECONDS` |
| `DBOS_UI_STORE_MIGRATE_URL` | `PHAROS_STORE_MIGRATE_URL` |
| `DBOS_UI_STORE_MIGRATE_URL_FILE` | `PHAROS_STORE_MIGRATE_URL_FILE` |
| `DBOS_UI_STORE_URL` | `PHAROS_STORE_URL` |
| `DBOS_UI_STORE_URL_FILE` | `PHAROS_STORE_URL_FILE` |
| `DBOS_UI_TEST_DBOS_PG_MAJOR` | `PHAROS_TEST_DBOS_PG_MAJOR` |
| `DBOS_UI_TEST_DBOS_PG_URL` | `PHAROS_TEST_DBOS_PG_URL` |
| `DBOS_UI_TEST_OIDC_UPSTREAM` | `PHAROS_TEST_OIDC_UPSTREAM` |
| `DBOS_UI_TEST_OLD_PG_URL` | `PHAROS_TEST_OLD_PG_URL` |
| `DBOS_UI_TEST_OTHER_PG_URL` | `PHAROS_TEST_OTHER_PG_URL` |
| `DBOS_UI_TEST_PG_URL` | `PHAROS_TEST_PG_URL` |
| `DBOS_UI_TEST_STORE_PG_MAJOR` | `PHAROS_TEST_STORE_PG_MAJOR` |

## How these claims are checked

| Claim | Proof |
| ----- | ----- |
| Settings, defaults, versions, numeric limits, grants, recipes, example files | `scripts/docs.test.ts` |
| The 50,000 row bound for unindexed filters and prefix search and which columns it applies to, the 1 hour contains-search and the index and text that lift it, the 1,000 row step count sort cap, facet, schedule, executor and page sizes, the schema 126 floor for actions, the 12 character minimum | The constants test in `scripts/docs.test.ts` ("the documented limits are the constants in the code") |
| Sign-in modes | `authModes` in `src/server/config.ts`, compared with the table by `scripts/docs.test.ts`; behavior in `tests/store/auth.test.ts` and `tests/store/oidc.test.ts` |
| Roles and the public and admin-only routes | `src/server/auth/policy.ts`; `src/server/auth/policy.test.ts` (public routes, admin-only reads, path variants); `src/server/auth/routeInventory.test.ts` (every route file against its stated role); each action's role in the action store tests (`tests/store/workflow-cancel.test.ts`, `workflow-restart.test.ts`, `workflow-fork.test.ts`, `workflow-delete.test.ts`, `workflow-enqueue.test.ts`) |
| Queue and schedule behavior in this guide | `tests/store/queue-actions.test.ts`, `tests/store/queue-caps.test.ts` (the 1,000, 100,000 and 10,000 caps with small values), `tests/store/schedule-actions.test.ts`, `src/server/actions/queueParameters.test.ts` and `scheduleRules.test.ts` (roles, TypeScript-only rules, time zone), plus the constants in `scripts/docs.test.ts` |
| Bulk actions: roles, cap, batch size, typed count, stop, closing entry, restart | `src/server/actions/bulk.test.ts`, `client.test.ts`, `src/server/auth/policy.test.ts`, `tests/store/workflow-bulk.test.ts` and `tests/e2e/workflow-bulk.supported.spec.ts`; the numbers in the bulk section are compared with the code by `scripts/docs.test.ts` |
| Never alters a DBOS database | `scripts/dbos-sql-guard.test.ts` ("statements that change a database are refused") and the read-only transaction on every session |
| Never evaluates a pickle | `tests/store/workflow-payload.test.ts` ("shows a pickle by its size only and sends none of its text") and the pickle marker test |
| Never shows a connection string back | `tests/store/connections.test.ts` ("shows the stored strings masked when editing", "never lets a password into the connection page, a refusal or the server log") |
| The documented SQL and index DDL work | `tests/store/docs-grants.test.ts`, run by the store job on Postgres 15 to 19 |
| The quick start and the proxy example | `scripts/verify-quick-start.sh`, run before every release |

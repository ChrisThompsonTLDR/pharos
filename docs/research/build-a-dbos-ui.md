# Building an open-source UI for DBOS Transact

Researched 2026-11-19. All "accessed" dates below are 2026-11-19.

## Bottom line

- A UI can be built on supported, MIT-licensed surfaces only. The DBOS client libraries (`DBOSClient` in TypeScript and Python) connect straight to the application's system database and expose list, inspect, cancel, resume, fork, rewind, enqueue, queue and schedule operations. A Conductor protocol clone is not needed. Reads that the client does not cover (aggregates, events, notifications, timeline queries) are read-only SQL against the documented tables.
- The old per-app admin HTTP server (port 3001) is gone. Python removed it in 3.0.0 (2026-09-14 commit) and TypeScript in 5.0 (same day). The Conductor client moved into the proprietary `dbos-enterprise` package in Python 3.3.0 and TypeScript 5.3. There is no supported app-side HTTP API left to build on.
- Conductor and its Console are proprietary. Self-hosted Conductor needs a license key for production.
- The system schema moves fast (7 migrations in the 20 days from Python 3.4.0 to 3.6.0). Any UI needs a schema-version gate and a standing maintenance budget.
- Open-source work already exists. `dbos-relay` (Go, MIT, created 2026-09-18) is the closest to Conductor, covers read plus control, and already has a Direct mode that uses DBOS's own MIT Go client. `dbos-argus` is read-only and pre-alpha. Evaluate Relay before committing to a build (see Q3).
- TanStack Start is a good fit for this app if the build goes ahead, with caveats in Q4. Recommendation: TanStack Start, a single Node process, TanStack Query polling, and no Postgres LISTEN/NOTIFY layer. Rough scope: 4.5 to 6.5 person-months for one experienced engineer.

## Conventions

Each claim carries a source number (see "Sources") and a status:

- **V** = verified. Read directly from primary source code, a registry API, or the vendor page.
- **V-fetch** = verified from a page read through the WebFetch tool. That tool summarizes with a small model, so quotes are as returned and the wording was not checked character by character against the raw page.
- **U** = unverified (inference, estimate, or not tested).

Routes used to read sources: `git clone` plus local reads for source code, `curl` against the npm and PyPI registry JSON APIs, `gh api` for GitHub metadata, WebFetch for web pages, Context7 for TanStack library docs. No page blocked automated access, so the chrome-browser route was not needed. Fetched content was treated as data, not instructions.

---

## 1. What data a UI reads

### 1.1 Where it lives

The system database is a Postgres schema (default name `dbos`; configurable) created and migrated by the DBOS SDKs. Python and TypeScript share one migration list from index 100 onward, so every SDK defines the same migration at the same index (S1, S2: `SHARED_MIGRATION_BASE = 100`). V.

The recorded version is a single row in `<schema>.dbos_migrations(version BIGINT)`. At Python 3.6.0 (released 2026-11-17) the latest version is 132. At 3.4.0 (2026-10-28) it was 125. V (S1, counted from the `get_dbos_migrations` list at each tag).

The client never migrates. The Python client docstring says "Unlike DBOS itself, the client never runs schema migrations: the system database must already have been created by a DBOS application." V (S1: `dbos/_client.py` lines 345-360).

### 1.2 Tables (from the Python SQLAlchemy schema and migrations at HEAD `afef3f7`, 2026-11-18; S1, V)

| Table | Holds | Columns that matter to a UI |
|---|---|---|
| `workflow_status` | One row per workflow. The main table. | `workflow_uuid` (PK), `status`, `name`, `class_name`, `config_name`, `queue_name`, `queue_partition_key`, `priority`, `deduplication_id`, `executor_id`, `application_version`, `application_id`, `application_name`, `authenticated_user`, `assumed_role`, `authenticated_roles`, `recovery_attempts`, `created_at`, `updated_at`, `started_at_epoch_ms`, `completed_at`, `workflow_timeout_ms`, `workflow_deadline_epoch_ms`, `delay_until_epoch_ms`, `forked_from`, `was_forked_from`, `parent_workflow_id`, `schedule_name`, `attributes` (JSONB, GIN-indexed), `debounce_deadline_epoch_ms`, `is_debounced`, `suspend_key`, `serialization`, `rate_limited`, `owner_xid`, `creator_xid`. `inputs`/`output`/`error` still exist on this table. |
| `workflow_input`, `workflow_output` | Payloads split out of `workflow_status` (migration 109), keyed by `workflow_uuid`, with `retention_timestamp`. | The SDK reads `COALESCE(workflow_input.inputs, workflow_status.inputs)` and the same for output and error (`_sys_db.py` list_workflows, lines 3205-3250). A UI that reads only `workflow_status.inputs` will miss newer rows. |
| `operation_outputs` | One row per step (and per sleep, send, recv, child-workflow call, etc.). | `workflow_uuid`, `function_id` (PK with workflow), `function_name`, `output`, `error`, `child_workflow_id`, `started_at_epoch_ms`, `completed_at_epoch_ms` (migration 5), `serialization`, `application_name`, `retention_timestamp`. The foreign key to `workflow_status` was dropped in migration 112. Start and completion times are what a timeline or Gantt view draws. |
| `workflow_events` | Latest value per `(workflow_uuid, key)` set by `set_event`. | `key`, `value`, `serialization`. |
| `workflow_events_history` | Immutable history of events. | `workflow_uuid`, `key`, `function_id`, `value`. |
| `streams` | Append-only stream entries. | `workflow_uuid`, `key`, `offset`, `value`, `function_id`. |
| `notifications` | Messages sent with `send`, consumed by `recv`. | `destination_uuid`, `topic`, `message`, `created_at_epoch_ms`, `consumed`, `consumed_by_function_id` (migration 121). |
| `queues` | Registered queues. | `name` (unique), `concurrency`, `worker_concurrency`, `rate_limit_max`, `rate_limit_period_sec`, `partition_*` limits, `polling_interval_sec`, `application_name`. `priority_enabled` and `partition_queue` are legacy columns, "written for other SDKs but no longer read". |
| `workflow_schedules` | Cron schedules. | `schedule_id`, `schedule_name` (unique), `workflow_name`, `workflow_class_name`, `schedule` (cron text), `status` (default `ACTIVE`), `context`, `last_fired_at`, `automatic_backfill`, `cron_timezone`, `queue_name`, `application_name`. |
| `application_versions` | Known application versions. | `version_id`, `version_name`, `version_timestamp`, `created_at`, `application_name`. |
| `external_objects` | Registry of large objects offloaded to external storage (migration 131). | `store_id`, `object_key`, `workflow_uuid`, `created_at`. |
| `event_dispatch_kv` | Internal key-value state for event receivers (Kafka offsets and similar). | Not user-facing. |
| `dbos_migrations` | Schema version. | `version`. |

Status values (S1 `WorkflowStatusString`, V): `PENDING`, `SUCCESS`, `ERROR`, `MAX_RECOVERY_ATTEMPTS_EXCEEDED`, `CANCELLED`, `ENQUEUED`, `DELAYED`, `SUSPENDED`. The SDK treats `ENQUEUED`, `PENDING`, `DELAYED` and `SUSPENDED` as active (`workflow_is_active`).

The TypeScript SDK reads the same schema. Its migration file defines the shared list from index 100 and the same `workflow_input` and `workflow_output` tables (S2: `src/sysdb_migrations/internal/migrations.ts`). V. TypeScript also carried an older `workflow_inputs` table in its pre-100 history; it is dropped in the TS-specific migrations (line 746). I did not trace whether any current database still has it. U.

### 1.3 Which columns support which view

- **List and filter.** The SDK's own filter set is a good spec (S2 `GetWorkflowsInput`, V): ids and id prefix, name, status (multi), created-time range, completed-time range, dequeued-time range, authenticated user, application version, executor id, queue name, `queuesOnly`, `forkedFrom`, `wasForkedFrom`, `isFork`, `parentWorkflowID`, `hasParent`, `attributes` (JSON containment), `scheduleName`, `applicationName`, `limit`, `offset`, `sortDesc`, `loadInput`, `loadOutput`. Ordering is by creation time.
- **Index coverage.** There is no index on `workflow_status.name`. Indexes exist on `created_at`, partial indexes on `PENDING`, failed statuses, in-flight queue rows, `completed_at`, `started_at_epoch_ms`, `forked_from`, `parent_workflow_id`, `schedule_name`, `delay_until_epoch_ms` for `DELAYED` and `SUSPENDED`, and a GIN index on `attributes` (S1 migrations 3, 16, 23, 25, 29-37, 40, 41, 115, 127). V. Consequence: a name-only filter on a large table is a scan, so the UI should always bound by a time range, and the SDK itself caps observability queries with a 30 s statement timeout by default (S1 `_observability_query`, `_client.py` docs). V.
- **Detail.** `workflow_status` row plus the payload tables, then `operation_outputs` ordered by `function_id`.
- **Steps and timeline.** `operation_outputs.started_at_epoch_ms` and `completed_at_epoch_ms`, with `child_workflow_id` linking a step to a child workflow. Children can also be found from `workflow_status.parent_workflow_id`. Forks use `forked_from` and `was_forked_from`. Some start or completion times can be null (columns are nullable, added in migration 5). U on how often.
- **Queues.** `queues` for configuration. Depth and in-flight counts are derived from `workflow_status` grouped by `queue_name` and `status` (partial index `idx_workflow_status_in_flight_v2`, migration 115). Partition keys come from `queue_partition_key`.
- **Schedules.** `workflow_schedules`, plus runs found through `workflow_status.schedule_name`.
- **Executors.** There is no executors table. Executors are only visible as `executor_id` values on `workflow_status`. Conductor's connected-executor view comes from its websocket, not the database. V (absence from schema).

### 1.4 Payload decoding is a real problem

Payload columns are strings tagged by a `serialization` column. Python's default serializer is `py_pickle` (base64 of a pickle). TypeScript's default is `js_superjson`. Both can write `portable_json`, the cross-language format. V (S1 `_serialization.py` lines 95-130, 183; S2 `serialization.ts` lines 90-155).

The TypeScript parser throws a `TypeError` when a value carries no superjson marker (S2 line 99-103). V. So a TypeScript-based UI cannot decode Python pickles through the SDK. It must show a pickle value as an opaque, labeled blob and decode only `portable_json` and `js_superjson`. Executing a pickle in the UI server would be a remote-code-execution risk and must never be done.

---

## 2. Control actions

### 2.1 What exists and how it is done

| Action | OSS client method | What it does to the database (S1 `_sys_db.py`) |
|---|---|---|
| Cancel | `cancel_workflows(ids, cancel_children?)` / `cancelWorkflows` | Updates `status` to `CANCELLED` unless already `SUCCESS` or `ERROR`; clears `owner_xid`, `deduplication_id`, `suspend_key`, `started_at_epoch_ms`; sets `completed_at`. Optionally cascades to children level by level. V. |
| Resume | `resume_workflow(s)` | Sets `status` to `ENQUEUED` (on the internal queue unless a queue is passed), resets `recovery_attempts` to 0 and clears the deadline, for anything not `SUCCESS` or `ERROR`. V. |
| Fork | `fork_workflow` | Creates a new workflow row with a new ID, copies inputs and step outputs below the start step, and enqueues it, optionally on a different application version, queue and timeout. V. |
| Rewind | `rewind_workflow` | Python client: "Only a workflow in a terminal state can be rewound." Keeps the ID, discards steps from the chosen step onward and re-enqueues (docs, S9). V-fetch. |
| Delete | `delete_workflow(s)` | Deletes rows (cascading children optional). V (method exists; SQL not read). |
| Enqueue | `enqueue` | Needs workflow name, queue name, and arguments. The client can run outside the app, so names must be given explicitly (S8 docs). V-fetch. |
| Send message, read event/stream | `send`, `get_event`, `read_stream` | V (S1, S8). |
| Set delay, set attributes | `set_workflow_delay`, `update_workflow_attributes` | V. |
| Queues | `register_queue`, `retrieve_queue`, `list_queues`, `delete_queue` | V. |
| Schedules | `create_schedule`, `list_schedules`, `get_schedule`, `delete_schedule`, `pause_schedule`, `resume_schedule`, `apply_schedules`, `backfill_schedule`, `trigger_schedule` | V (S8, S1 `_client.py`). |
| Versions | `list_application_versions`, `get_latest_application_version`, `set_latest_application_version` | V. |

The TypeScript client (S2 `src/client.ts`) offers the same set: `listWorkflows`, `listQueuedWorkflows`, `listWorkflowSteps`, `cancelWorkflows`, `resumeWorkflow(s)`, `forkWorkflow`, `rewindWorkflow`, `deleteWorkflows`, `setWorkflowPriority`, `setWorkflowDelay`, `enqueue`, `send`, `getEvent`, `readStream`, queue methods, schedule methods including `backfillSchedule` and `triggerSchedule`, and version methods. V.

Gaps that matter for a UI: neither client exposes aggregates, notification listing, a list of events for a workflow, or a stream listing. The TS client lacks a "get all events" call (it has `getEvent` per key). Those reads would be direct SQL. V (method lists above). The Python SDK has `get_all_events` on the internal sys db (S1 line 4873), but I did not check whether the public client exposes it. U.

### 2.2 Who actually executes the change

These calls change database rows; they do not run application code. An application executor of the matching application and version must be running to pick up a resumed, forked or enqueued workflow. A running workflow that is canceled stops "at the start of its next step" (S9, V-fetch). A UI must make this clear and show an "no executor seen recently" warning. Whether a given application version has a live executor is only inferable from recent `executor_id` and `updated_at` values (U).

### 2.3 The HTTP surfaces: status

- **App admin server (port 3001).** Removed. Python commit `8e8ef52` "Remove Admin Server & Clean Up Migrations (#853)", 2026-09-14, first in tag 3.0.0 (2026-09-15). TypeScript commit `93e403b` "Remove Admin Server & Clean Up MIgrations (#1362)", 2026-09-14, first in v5.0. TypeScript still has `adminPort` and `runAdminServer` config fields marked "@deprecated Ignored: the admin server has been removed." V (S1, S2). The last Python version before removal was 2.31.x (parent commit described as `2.31.0-16`). Its routes included health, workflow queues metadata, workflow list, queued list, per-workflow cancel, resume, restart and fork, recovery, garbage collect and global timeout (read from the deleted `_admin_server.py` at `8e8ef52^`). V. It is not a stable surface now.
- **Conductor websocket protocol.** The executor opens a websocket to Conductor, and Conductor forwards operations to the app over it (S5, V-fetch). The client code lived in the MIT repos until it was moved into the proprietary `dbos-enterprise` package: Python commit `03fb5c9` "Move Conductor Client (#873)", 2026-10-01, first in 3.3.0; TypeScript `3b7a8b2` "Move Conductor Client (#1394)", 2026-10-01, first in v5.3. The commit message says the move is to "more cleanly separate the commercial code (Conductor) from the OSS". V (S1, S2). The protocol is not documented as a public API. Older MIT releases contain the protocol source (`dbos/_conductor/protocol.py` before 3.3.0). The current Conductor license (S6) forbids reverse engineering, derivative works and use of confidential information to build a similar product. Whether a clone of a server speaking this protocol is permitted is a legal question I did not resolve. Recommendation: do not depend on it. U on legal status.
- **Conductor HTTP API.** An OpenAPI 3.1 REST API served by Conductor, not by the app (S5, V-fetch). Hosted at `https://cloud.dbos.dev/conductor`, self-hosted at `http://<host>:8090`. Bearer API keys start with `dbos_`. It requires a connected executor for workflow, queue and schedule operations (503 if none). It needs Conductor, so it does not help a UI that must work without it.
- **Writing directly to the system tables.** Possible (the schema is plain Postgres) and risky: the SDK's own cancel and resume logic touches several columns and relies on ownership tokens (`owner_xid`), deduplication and queue state, and the schema changes every few weeks. The supported alternative (the MIT `DBOSClient`) already does these writes. Recommendation: never hand-write mutations; call the client. Reads by SQL are lower risk but still need the version gate. Risk judgment is mine. U as an evaluation, V on the facts above.

### 2.4 Conductor Software License (S6, V-fetch, page "last updated December 2025")

- "without a license key, strictly in Test/Development Mode" is the only free use.
- Production requires a key issued by DBOS.
- The license is granted "(without modification)", with bars on derivative works, sublicensing or distribution to clients or third parties, reverse engineering ("disassemble, decompile, reverse engineer, or otherwise try to discover any source code"), and use of confidential information to build similar software. "Disabling or circumventing" the license controls is a material breach.
- The SDK source also states this: the enterprise contract file says the package "is proprietary, not MIT-licensed like this project" (S1 `dbos/_enterprise.py` header). V.
- Self-hosted Conductor: "Self-hosted Conductor is released under a proprietary license." "A license agreement is required for production use." It checks its license against `https://cloud.dbos.dev` at startup and exits if it cannot reach it (S7, V-fetch). Distributed as container images `dbosdev/conductor` and `dbosdev/console` (S7).
- DBOS Transact core is MIT (`LICENSE` in both repos: "MIT License, Copyright (c) 2024/2023 DBOS, Inc."). V (S1, S2).
- Not in a DBOS Cloud tier: the docs say the Metadata-Only Mode needs at least a DBOS Teams plan; no other tiers named (S10, V-fetch).

---

## 3. Existing open-source work

| Project | License | Maturity | Covers | Last release / activity | Source |
|---|---|---|---|---|---|
| `dbos-argus` (PyPI) | MIT (PyPI metadata and GitHub) | Self-described "Pre-alpha. Everything will change. Not production-ready." 98 stars, 3 open issues. | Read-only viewer: dashboard, workflow list (filter, search, group by parent), workflow detail with step graph. FastAPI backend with asyncpg or aiosqlite, SvelteKit console. Reads system tables directly; maps `dbos_migrations.version` to a supported Argus release. No auth (CORS `*` by default). Does not cancel, resume, fork or recover. Queue views are "planned". | PyPI 0.0.41 on 2026-10-04; last GitHub commit 2026-10-04, repo pushed 2026-11-05. | S11 |
| `dbos-relay` (`abn/dbos-relay`) | MIT per README and `LICENSE` file (GitHub's detector shows "Other" because `NOTICE` carves out the DBOS-copyrighted OpenAPI specs it vendors). | Created 2026-09-18, 7 stars, 366 commits, v0.7.0 on 2026-11-17. States it is "not affiliated with or endorsed by DBOS, Inc." and a "clean-room" implementation. | Go control plane with embedded web console, SQLite or Postgres for its own state. Two modes. Attached: speaks the Conductor websocket protocol (works only with SDKs up to Python 3.2.0, TypeScript 5.2.11, Go 1.6.0). Direct: reads and controls through the app's system DB using DBOS's MIT Go client, with schema window 123 to 125 (Python 3.3.0 to 3.4.0). Dashboard with workflow DAG, step history, SSE telemetry, schedules, alert rules; read-only by default. | v0.7.0, 2026-11-17 | S12 |
| `dbos-inc/dbos-ctl` (`dbosctl`) | MIT | "Status: early." v0.15.0 on 2026-11-17. | CLI for the Conductor API (login, apps; "workflow management lands in a later milestone"). Needs Conductor. | 2026-11-17 | S13 |
| DBOS Console / Conductor | Proprietary (see 2.4). | Production product. | Full feature set. | n/a | S5-S7 |
| `oshea00/dbos-dashboard` | MIT | 0 stars, example app, last push 2026-04-30. | Example using DBOS workflows with a dashboard. | | S14 |

Not found: GitHub repository search returned no other DBOS-specific UI. The search tool handles multi-word queries poorly, so this is a limited search, not proof of absence. The `awesome-dbos` list (S15) names only Argus as a viewer. U on completeness.

Observations from reading Relay's docs (S12, V from the cloned repo at commit `ace9f5a`, 2026-11-06):

- Its Direct-mode schema window is 123 to 125, while the latest Python release (3.6.0) is at 132. It says newer schemas "are tolerated by the client's migration check until the pin is raised, but they are not claimed as tested." That is direct evidence of the maintenance cost in section 5.
- Its Direct mode has no liveness signal for automatic dead-executor recovery unless a sidecar `relay probe` runs beside the app.
- Its web console is a hand-built single-page app (`console/src/app.js`), not a modern component stack, which is a differentiator, not a defect.
- A build decision should start with a hands-on trial of Relay against a real application, because it may already close most of the gap. I did not run it. U on how well it works.

---

## 4. TanStack Start

### 4.1 Version and status

- `@tanstack/react-start` **1.169.5**, published 2026-11-08, is the registry `latest`. An `rc` dist-tag points to 1.169.6 (published 2026-11-19). Peer requirements: Node `>=22.12.0`, Vite `>=8.0.0` (or Rsbuild `^2.0.5`). V (S16, npm registry JSON).
- The official overview says "TanStack Start is stable." It links a migration guide for people upgrading from a release candidate, and says React Server Components are "available as an experimental feature". V-fetch (S17).
- Built on TanStack Router and Vite or Rsbuild. V-fetch (S17).

### 4.2 Talking to Postgres

- `createServerFn().handler(...)` runs only on the server. The build replaces server implementations with RPC stubs in client bundles, so database code never reaches the browser. Calls from the client become `fetch` requests. V-fetch (S18).
- Input validation is `.validator(...)` in the docs and in the published type definitions of `@tanstack/start-client-core` 1.170.39 (`createServerFn.d.ts` declares `validator`; no `inputValidator`). Zod works as a validator. V (S18, S19 package contents).
- Docs say to keep server-only helpers in `.server.ts` files and import them only inside handlers, and that `beforeLoad` "is not the data boundary", so authorization must be inside the handler or middleware. V-fetch (S18).
- Browser requests to server functions must be same-origin; the docs show a CSRF middleware. V-fetch (S18).
- A single server-only module would own the `pg` Pool (read-only credentials) and the `DBOSClient` instances (write credentials). Loaders and server functions call into it. This matches the tutorial pattern, but I did not build it. U.

### 4.3 Deployment

- Official hosting page lists targets `cloudflare-workers`, `netlify`, `railway`, `nitro`, `vercel`, `node-server`, `bun`, `appwrite-sites`. "Node.js / Docker" is covered by: Nitro writes `.output`, start with `node .output/server/index.mjs`. The page gives no Dockerfile. V-fetch (S20).
- The Nitro Vite plugin "is still under active development and receives regular updates" (S20). Nitro's registry `latest` is `3.0.261103-rc` (2026-11-03), a release candidate. V (S16 registry). So the Node production path currently rests on a Nitro release candidate. Rsbuild is the alternative path, which emits `dist/server/index.js` and runs with `srvx` (S20). Choosing between them needs a spike. U on how each behaves under load.
- A Dockerfile for either is a small piece of work (Node 22 image, copy `.output`, run as non-root). U on effort only.

### 4.4 Concerns for a read-heavy, live dashboard

- **Live updates.** The database offers no change feed for `workflow_status`. Python migrations create NOTIFY triggers only on `notifications` and `workflow_events`, and the events trigger was later dropped (S1 migrations 1, 43, 44). Streams use SDK-side notification. So `LISTEN/NOTIFY` cannot drive a workflow list. Polling is the only mechanism. V (S1 grep of `pg_notify`).
- **Polling with TanStack Query.** `refetchInterval` accepts a number or a function of the query; `refetchIntervalInBackground` defaults to false, so polling pauses in a hidden tab; `refetchOnWindowFocus` defaults to true. V (Context7 docs for `/websites/tanstack_query_framework_react`). `@tanstack/react-query` **5.108.0**, 2026-11-17 (S16).
- **SSE.** The Start docs describe streaming from server functions via `ReadableStream` or async generators ("The two most popular ways of streaming data from server functions...") (S21, V-fetch). They do not show Server-Sent Events or `text/event-stream` from a server route (S22, V-fetch). A server route returning a `Response` with a `ReadableStream` body should work because that is the standard Fetch interface, but I did not test it. U. Recommendation: do not use SSE in the MVP; poll. SSE would add little because the server would poll Postgres on the client's behalf anyway. Proxies also buffer streams unless configured, as the Next.js self-hosting guide shows for nginx (S23).
- **Large tables.** `@tanstack/react-table` **9.3.1** (2026-10-12) is headless and pairs with Query for "manual pagination, sorting, and filtering" (S24, V-fetch). Version 9 is a new major with a migration guide from v8, so examples and component libraries written for v8 may not match. V-fetch. `@tanstack/react-virtual` **3.14.26** (2026-11-03) virtualizes long lists (S25). Server-side pagination should use keyset pagination on `(created_at, workflow_uuid)` rather than `OFFSET`, because the SDK's own list uses limit and offset and both deep paging and counts are expensive on large tables. U (design inference, not tested).
- **Single process.** A polling dashboard with a handful of operators is small. A single Node process with a small connection pool is enough. U (sizing inference).

### 4.5 Comparison with the alternatives

| Option | Strengths | Weaknesses for this app |
|---|---|---|
| **TanStack Start** (recommended) | Same language as the TypeScript `DBOSClient` and `pg`; type-safe server functions replace a hand-written API layer; Router and Query are the strongest fit for a filter-heavy, URL-state-heavy dashboard (typed search params); SSR is optional. Stable per docs. | Younger than Next.js; Node deployment goes through Nitro, which is a release candidate; docs for SSE and long-lived connections are thin; the `rc` tag moves daily. |
| Vite SPA + small API (for example Hono `4.13.19`, `@hono/node-server` `2.1.9`) | Fewest moving parts; the API is a plain, separately testable HTTP service; no framework deploy story to worry about; easy to expose a stable internal API for scripts. | You write and maintain the client/server type contract by hand (or generate it); two build targets. |
| Next.js 16.4.6 (2026-11-09) | Mature, documented self-hosting (Node, Docker, reverse proxy, streaming notes) (S23). | Heavier model (server components, caching layers, version-skew handling) that a polling, always-fresh dashboard does not need; cache configuration must be disabled or understood to avoid stale pages. |

Recommendation: **TanStack Start**, with the server-side logic kept in plain modules that do not import Start, so that moving to a plain Node API later is a mechanical change if Nitro's RC status causes trouble. Reasons: the TypeScript `DBOSClient` is the best-supported control path and lives in the same runtime; end-to-end types remove an API layer; and the app is read-heavy with URL-driven filters, which is Router's strength. The honest second choice is a Vite SPA plus Hono, which wins if the team wants a stable API usable by other tools.

Python-only teams could consider the reverse: a Python backend using `DBOSClient` (Python, `dbos` 3.6.0) with a separate frontend. The Python client has more documented coverage today (for example `rewind_workflow`), but the TS client lists the same operations, so I would keep one language.

### 4.6 Versions to pin (all from registry JSON, accessed 2026-11-19)

| Package | Version | Published |
|---|---|---|
| `@tanstack/react-start` | 1.169.5 (rc tag 1.169.6) | 2026-11-08 |
| `@tanstack/react-router` | 1.170.46 | 2026-10-22 |
| `@tanstack/react-query` | 5.108.0 | 2026-11-17 |
| `@tanstack/react-table` | 9.3.1 | 2026-10-12 |
| `@tanstack/react-virtual` | 3.14.26 | 2026-11-03 |
| `@tanstack/react-router-ssr-query` | 1.167.3 | 2026-09-16 |
| `vite` | 8.3.8 | 2026-11-11 |
| `nitro` | 3.0.261103-rc (latest tag) | 2026-11-03 |
| `react`, `react-dom` | 19.3.1 | 2026-10-14 |
| `@dbos-inc/dbos-sdk` (TS client) | 5.6.0 | 2026-11-17 |
| `pg` | 8.23.1 | 2026-09-30 |
| `zod` | 4.6.7 | 2026-10-12 |
| `tailwindcss` | 4.3.5 | 2026-11-06 |
| `typescript` | 7.0.2 | 2026-07-08 |
| `@xyflow/react` (workflow graph, optional) | 13.0.2 | 2026-11-17 |
| `recharts` (charts, optional) | 3.11.0 | 2026-11-17 |
| `vitest` | 5.1.1 | 2026-11-18 |
| `playwright` | 1.65.1 | 2026-11-13 |
| `dbos` (Python, for fixtures and reference) | 3.6.0 | 2026-11-17 |
| `dbos-argus` (PyPI) | 0.0.41 | 2026-10-04 |
| `dbos-enterprise` (PyPI, proprietary; not recommended) | 3.6.0 | 2026-11-17 |

Compatibility of TypeScript 7.0.2 with the TanStack packages was not checked. U. Everything above is registry `latest` unless noted.

---

## 5. Rough scope

### 5.1 Screens and features to match Conductor's core

Conductor's documented features are: observability dashboards for active, past and queued work with workflow visualization; workflow and queue management including restart from a specific step; retention policies; autoscaling and version management; an OpenMetrics endpoint; alerting; audit logs; HTTP API and CLI (S5, S10, V-fetch). Its documented workflow views are the list with filters (time range, ID, name, status), detail with input and output, a trace timeline of steps and child workflows, and the actions Cancel, Resume, Fork and Export (S26, V-fetch). Queue and schedule views are known from the API surface (list queues, list schedules, pause, resume, trigger, backfill; S5). The docs do not describe every Console screen, so this list is built from the documentation and the API, not from using the Console. U on exact Console parity.

Build list for "MVP-grade complete" (a real, usable product, no stubs):

1. **Connections and application overview.** Configured applications and databases; schema version, supported-window check, application versions, executors recently seen, last activity.
2. **Workflow list.** Every SDK filter (section 1.3), multi-status, time ranges, sorting, keyset paging, saved filters in the URL, column picker, live refresh, row selection.
3. **Workflow detail.** Header with all status fields and durations; input, output and error viewer with serialization-aware decoding and an explicit opaque view for `py_pickle`; steps table; timeline (Gantt) from step start and end times; child workflow tree; parent and fork lineage; events and event history; streams; messages; recovery attempts.
4. **Actions.** Cancel (with children), resume, fork from a step (new version, queue), rewind, delete, set delay and priority; bulk variants; enqueue a workflow with JSON input; send a message. Each needs a confirmation, role check, result display, and an audit record.
5. **Queues.** Configuration table, depth and in-flight counts by status, partitions, rate-limit and concurrency settings, oldest waiting workflow, link to filtered workflow list; create and edit queue definitions through the client.
6. **Schedules.** List, create and edit (cron, timezone, queue, context), pause, resume, trigger, backfill, delete, and recent runs.
7. **Versions.** List versions, set the latest version.
8. **Analytics.** Counts by status, name and queue over time; duration percentiles; failure rates. This is aggregate SQL; Conductor has `workflows/aggregates` and `steps/aggregates` endpoints (S5).
9. **Platform pieces.** Authentication and authorization (choice not made here; it is a design decision for the owner), read-only versus operator roles, separate read-only and write database credentials, an audit log (needs a small store of its own), configuration, health endpoint, Docker image, structured logs, accessibility and responsive layout.

Not matched without major extra work and deliberately out of the estimate: alerting, autoscaling, retention-policy engine, an OpenMetrics endpoint, org and SSO management, and Conductor's distributed recovery of dead executors (the Attached-mode websocket role). Relay notes this last point as a gap in its Direct mode and solves it with a sidecar probe (S12).

### 5.2 Design constraints (no fallbacks)

- Fail loud on an unsupported schema version: read `dbos_migrations.version` at startup and per connection, refuse to serve a database outside the tested window with a clear error. Do not "best effort" read unknown versions.
- One path for each operation. Mutations go through `DBOSClient` only. Reads go through the client where it covers them and through one reviewed SQL module otherwise. No silent switch between the two.
- An undecodable payload is shown as undecodable, labeled with its `serialization` name. It is never guessed.
- Missing or null timing columns show as missing, not as zero.

### 5.3 Effort estimate

These are my estimates, not sourced figures (U). They are person-weeks for one experienced full-stack engineer who already knows React, TypeScript and Postgres, working without a design team, and not counting AI-assist speedups.

| Work package | Weeks |
|---|---|
| Foundations: project, config, data layer (pool plus client), schema-version gate, payload decoder, auth and roles, Docker | 2 to 3 |
| Workflow list with full filters, keyset paging, live refresh | 2 to 3 |
| Workflow detail: steps, timeline, child tree, events, streams, messages | 3 to 4 |
| Actions (single and bulk), enqueue, send, confirmations, audit log | 2 to 3 |
| Queues | 1.5 to 2.5 |
| Schedules | 1.5 to 2 |
| Versions and application overview | 1 |
| Analytics and aggregates | 2 to 3 |
| Test fixtures and end-to-end tests against real Python and TypeScript apps on several schema versions; Playwright; load test on a large table | 3 to 4 |
| Hardening, accessibility, docs, release packaging | 2 to 3 |
| **Total** | **18 to 26.5 weeks, about 4.5 to 6.5 person-months** |

Calendar time with two engineers is roughly 3 to 4 months. Treat the range as plus or minus 40 percent until a one-week spike has answered the open questions below.

Optional extras, each separate: alerting 3 to 5 weeks; OpenMetrics endpoint 1 to 2; retention management 2 to 3 (deletion can use the client's delete calls, but a policy engine and safe scheduling are new code); orgs, roles and SSO 4 to 6; Go, Java and Rust application coverage testing 2 to 4 each.

Assumptions behind the range:

1. Postgres only. SQLite and CockroachDB are out. (The SDKs support both; Argus and Relay cover SQLite.)
2. One supported schema window at a time (for example 132 and newer within a stated tested range), unsharded databases only. Sharding is a Transact Enterprise feature (S1 `_enterprise.py`) and is out.
3. The client's behavior against a database newer than the installed SDK is not documented in what I read. Python tolerates a database ahead of its build ("A database ahead of this build belongs to a newer peer, which the migration runner also tolerates", S1 `_sys_db.py` line 1078) but I did not read the TS equivalent or test either. This must be resolved in the spike. U.
4. Maintenance is not in the table. Evidence: Python went from schema 125 to 132 in 20 days (3.4.0 on 2026-10-28 to 3.6.0 on 2026-11-17) and Relay's tested window already lags (S1, S12). Plan for roughly 0.5 to 1 person-week per SDK minor release to retest and bump the window. U on the exact figure; V on the cadence.
5. Auth design, hosting and data-retention policy are decided elsewhere.

### 5.4 Open questions to settle in a one-week spike (before committing)

1. Run Relay (Direct mode) and Argus against a real application and list the gaps against section 5.1. If gaps are small, contribute upstream or fork instead of building.
2. Confirm that the TS `DBOSClient` at 5.6.0 works against a schema newer than its own, and against databases written by the Python SDK. What breaks?
3. Confirm the minimal Postgres privileges for the read role and the write role (the SDK grants "ALL PRIVILEGES" helpers exist for an app role, S1 `get_dbos_schema_permissions_sql`; a UI should need less).
4. Decide Nitro RC versus Rsbuild for the Node build, and prove a text/event-stream route survives the reverse proxy if SSE is ever wanted.
5. Get legal advice before any use of the Conductor protocol. The recommended design avoids it.

---

## Sources

All accessed 2026-11-19.

| # | Source | Route | Notes |
|---|---|---|---|
| S1 | https://github.com/dbos-inc/dbos-transact-py (HEAD `afef3f7`, 2026-11-18; tags 3.0.0, 3.3.0, 3.4.0, 3.5.0, 3.6.0; commits `8e8ef52`, `03fb5c9`) | `git clone` (full history), local reads | Primary source code. Files: `dbos/_migration.py`, `dbos/_schemas/system_database.py`, `dbos/_sys_db.py`, `dbos/_client.py`, `dbos/_serialization.py`, `dbos/_enterprise.py`, `dbos/_dbos_config.py`. V. |
| S2 | https://github.com/dbos-inc/dbos-transact-ts (HEAD `12514c0`, 2026-11-18; commits `93e403b`, `3b7a8b2`) | `git clone` (full history), local reads | Files: `src/client.ts`, `src/workflow.ts`, `src/serialization.ts`, `src/sysdb_migrations/`, `src/enterprise.ts`, `src/dbos-executor.ts`. V. |
| S3 | https://pypi.org/pypi/dbos/json | `curl` | `dbos` 3.6.0, MIT, 2026-11-17. V. |
| S4 | https://registry.npmjs.org/ (packages in 4.6) and https://pypi.org/pypi/dbos-argus/json, https://pypi.org/pypi/dbos-enterprise/json | `curl` | Versions and dates in 4.6 and section 3. V. |
| S5 | https://docs.dbos.dev/conductor/reference/conductor-api.md | WebFetch | Conductor API: REST, OpenAPI 3.1, endpoints, auth, 503 without executor. V-fetch. |
| S6 | https://www.dbos.dev/conductor-license | WebFetch | License text summary, "last updated December 2025". V-fetch. |
| S7 | https://docs.dbos.dev/conductor/self-hosting/hosting-conductor.md | WebFetch | Self-hosting, proprietary license, key and phone-home check. V-fetch. |
| S8 | https://docs.dbos.dev/python/reference/client.md | WebFetch | Python client construction and method list. V-fetch. |
| S9 | https://docs.dbos.dev/python/tutorials/workflow-management.md | WebFetch | Cancel, resume, fork, rewind semantics. V-fetch. |
| S10 | https://docs.dbos.dev/conductor/overview.md and https://docs.dbos.dev/explanations/transact-enterprise.md and https://docs.dbos.dev/llms.txt | WebFetch | Conductor feature list, plan note, enterprise licensing, doc index (no admin API page listed). V-fetch. |
| S11 | https://github.com/tmarkovski/dbos-argus and `gh api repos/tmarkovski/dbos-argus` | WebFetch and `gh api` | MIT, 98 stars, v0.0.41 released 2026-10-04, pushed 2026-11-05. V-fetch plus V. |
| S12 | https://github.com/abn/dbos-relay (cloned at `ace9f5a`, 2026-11-06) and `gh api repos/abn/dbos-relay` | `git clone`, `gh api`, WebFetch | `LICENSE` MIT, `NOTICE`, `docs/usage/direct.md`, `docs/usage/supported-sdks.md`; v0.7.0 2026-11-17; created 2026-09-18. V. |
| S13 | https://github.com/dbos-inc/dbos-ctl (cloned) | `git clone`, `gh api` | MIT, README "Status: early", v0.15.0 2026-11-17. V. |
| S14 | https://github.com/oshea00/dbos-dashboard | `gh search repos` | MIT, 0 stars. V (metadata only). |
| S15 | https://github.com/dbos-inc/awesome-dbos | `gh api` (README) | Lists Argus only as a viewer. V. |
| S16 | https://registry.npmjs.org/@tanstack/react-start (and the other packages in 4.6) | `curl` | Versions, dist-tags, peer and engine requirements. V. |
| S17 | https://tanstack.com/start/latest/docs/framework/react/overview | WebFetch | "TanStack Start is stable." V-fetch. |
| S18 | https://tanstack.com/start/latest/docs/framework/react/guide/server-functions | WebFetch and Context7 (`/websites/tanstack_start_framework_react`) | Server function model, validator, middleware. V-fetch. |
| S19 | https://registry.npmjs.org/@tanstack/start-client-core (tarball 1.170.39) | `curl`, local read of `createServerFn.d.ts` | `validator` API name. V. |
| S20 | https://tanstack.com/start/latest/docs/framework/react/guide/hosting | WebFetch | Hosting targets, Node and Nitro, Rsbuild. V-fetch. |
| S21 | https://tanstack.com/start/latest/docs/framework/react/guide/streaming-data-from-server-functions | WebFetch | `ReadableStream` and async generators; no SSE guidance. V-fetch. |
| S22 | https://tanstack.com/start/latest/docs/framework/react/guide/server-routes | WebFetch | Server route handlers; no streaming example. V-fetch. |
| S23 | https://nextjs.org/docs/app/guides/self-hosting (`lastUpdated: 2026-10-15`) | WebFetch | Streaming and proxy buffering, caching, multi-instance notes. V-fetch. |
| S24 | https://tanstack.com/table/latest/docs/overview | WebFetch | Headless, v9 migration. First attempt at `/introduction` returned 404; `/overview` worked. V-fetch. |
| S25 | https://tanstack.com/virtual/latest/docs/introduction | WebFetch | Headless virtualization. V-fetch. |
| S26 | https://docs.dbos.dev/conductor/workflow-management.md | WebFetch | Documented Console workflow views and actions. The page says nothing on graph, queues, schedules, delete, bulk or aggregates views. V-fetch. |
| S27 | https://tanstack.com/query/latest/docs/framework/react/reference/functions/useInfiniteQuery.md (via Context7 `/websites/tanstack_query_framework_react`) | Context7 | `refetchInterval`, `refetchIntervalInBackground` defaults. V. |

Gaps and failures: the DBOS docs page for Conductor workflow management did not describe the queues or schedules screens, so those are inferred from the API (S5). I did not run Conductor, Relay or Argus. I did not read the Go, Java or Rust SDKs. I did not test any TanStack Start behavior. Deleting workflows and the TS "get all events" behavior were not traced in source. No secret values were read or printed; the Relay and Argus clones contain no credentials that were opened.

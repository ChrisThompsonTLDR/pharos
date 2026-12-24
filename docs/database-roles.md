# Database roles for a DBOS database

The app can use two credentials for a DBOS database: a read-only one for every screen, and a write one that only the supported `DBOSClient` actions use. Create both so a viewer-only deployment can run on the read-only role and a leaked credential can do as little as possible. With only one URL the app uses it for both, and the Connections screen says so.

The SQL below is the measured grant set from the Postgres roles research (branch `research/postgres-roles`, commit `8536d40fe10f33a010f2e500a14d6994d7bdad1d`, run on Postgres 15.20, 18.7 and 19rc2 with DBOS schemas 125 and 132). It is the contract: the connection check compares each credential with it (`src/server/dbos/grants.ts`), and these tests keep the documentation, the research SQL and the code equal:

- `scripts/docs.test.ts` (unit, runs in `npm test`): the SQL in this file is statement for statement the research SQL in `tests/e2e/research/postgres-roles-grants.sql`, and that SQL gives exactly the tables and privileges of `src/server/dbos/grants.ts`.
- `tests/store/docs-grants.test.ts` (store tests, run on Postgres 15 to 19): it applies the SQL of this file to a fresh DBOS-shaped database at schema 125, 130, 131, 132 and 142 and runs the connection check, which must pass with no failure, for the two roles together and for a single role that holds both sets without the two `ALTER ROLE` lines (and proves that role can insert, and that the read-only role with the lines cannot).

Use your own role names and passwords. The statements name the schema `dbos`, the default; if the application set `dbos_system_schema`, the app reads the `dbos` schema for now, so a different name is not supported yet.

## Read-only role

`USAGE` on the schema and `SELECT` on 12 tables, plus `external_objects` from schema version 131 (13 tables). It needs no `EXECUTE` on any function and no sequence rights, and it does not read `event_dispatch_kv`.

```sql
CREATE ROLE dbosui_ro LOGIN PASSWORD '<secret>' NOSUPERUSER NOCREATEDB NOCREATEROLE;
GRANT USAGE ON SCHEMA dbos TO dbosui_ro;
GRANT SELECT ON
  dbos.application_versions, dbos.dbos_migrations, dbos.notifications, dbos.operation_outputs,
  dbos.queues, dbos.streams, dbos.workflow_events, dbos.workflow_events_history,
  dbos.workflow_input, dbos.workflow_output, dbos.workflow_schedules, dbos.workflow_status
TO dbosui_ro;
GRANT SELECT ON dbos.external_objects TO dbosui_ro;   -- schema version 131 and up only
-- optional, defense in depth (not a boundary):
ALTER ROLE dbosui_ro SET default_transaction_read_only = on;
ALTER ROLE dbosui_ro SET statement_timeout = '30s';
```

- The `default_transaction_read_only` setting is advice, not a boundary: a session can switch it off. The grants are the boundary. The app also runs every read in a `BEGIN READ ONLY` transaction. Use these two `ALTER ROLE` lines only on a role that is never the write URL.
- The version gate needs `SELECT` on `dbos.dbos_migrations`, which is why the write role below cannot be the only credential of a connection.
- Measured on schemas 125 to 142: every read of the app needs only these tables. Removing `SELECT` on any one of them failed a read, and the connection check names the missing table and privilege.

## Write role

Eleven tables with per-table privileges, no `TRUNCATE`, no function grants:

```sql
CREATE ROLE dbosui_rw LOGIN PASSWORD '<secret>' NOSUPERUSER NOCREATEDB NOCREATEROLE;
GRANT USAGE ON SCHEMA dbos TO dbosui_rw;
GRANT SELECT, UPDATE                 ON dbos.application_versions    TO dbosui_rw;
GRANT SELECT, INSERT, DELETE         ON dbos.notifications           TO dbosui_rw;
GRANT SELECT, INSERT, DELETE         ON dbos.operation_outputs       TO dbosui_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON dbos.queues                  TO dbosui_rw;
GRANT SELECT, INSERT, DELETE         ON dbos.streams                 TO dbosui_rw;
GRANT SELECT, INSERT, DELETE         ON dbos.workflow_events         TO dbosui_rw;
GRANT SELECT, INSERT, DELETE         ON dbos.workflow_events_history TO dbosui_rw;
GRANT SELECT, INSERT, DELETE         ON dbos.workflow_input          TO dbosui_rw;
GRANT SELECT, DELETE                 ON dbos.workflow_output         TO dbosui_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON dbos.workflow_schedules      TO dbosui_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON dbos.workflow_status         TO dbosui_rw;
```

- This is the union over 38 client calls (7 reads, 29 actions and the 2 documented SQL functions), measured with the TypeScript client on Postgres 15.20 and 18.7, schema 125 with client 5.4.0 and schema 132 with client 5.6.0. Every call passed under exactly this set, also with the read-only grants added. Every action the app performs today is inside it: no queue or schedule action needs a privilege beyond the eleven tables above.
- It does not include `dbos.dbos_migrations`, which the client never reads. A connection with only one URL needs both sets on that one role: run both blocks for the same role, **but skip the two optional `ALTER ROLE` lines of the read-only block**. `default_transaction_read_only = on` makes every write of that role fail with "cannot execute INSERT in a read-only transaction", even where the privilege is granted, and the app does not switch it off for actions. The check then names any privilege still missing.
- The DBOS FAQ grant (`GRANT ALL PRIVILEGES ON ALL TABLES`) also works but includes `TRUNCATE`, which would let a leaked credential erase every workflow. The connection check refuses `TRUNCATE` on the write URL.
- Narrower write roles are possible (a role without `DELETE` can still cancel, resume, fork, enqueue and send), but the app has one write URL per connection and enforces its own roles (viewer, operator, admin) itself. A two-role deployment was not run.

### If `CONNECT` was revoked from `PUBLIC`

Postgres grants `CONNECT` on a database to everyone by default. If your database revoked it, add:

```sql
GRANT CONNECT ON DATABASE <database> TO dbosui_ro, dbosui_rw;
```

## Measured grants per action

What the write role needs for each action the app performs today (`S` select, `I` insert, `U` update, `D` delete), on top of `USAGE` on the schema. Each was found by removing one privilege at a time until the call failed (research section 3.2).

| Action | The client call | Grants it needs |
| ------ | --------------- | --------------- |
| Cancel, with or without children | `cancelWorkflow` | `workflow_status` SU |
| Resume | `resumeWorkflow` | `workflow_status` SU |
| Fork | `forkWorkflow` | `operation_outputs` SI; `streams` SI; `workflow_events` I; `workflow_events_history` SI; `workflow_input` SI; `workflow_status` SIU |
| Rewind | `rewindWorkflow` | `notifications` SD; `operation_outputs` SD; `streams` SD; `workflow_events` SID; `workflow_events_history` SD; `workflow_output` SD; `workflow_status` SU |
| Delete, with or without children | `deleteWorkflow` | `operation_outputs` SD; `workflow_input` SD; `workflow_output` SD; `workflow_status` SD (the events, streams and notifications rows go through their `ON DELETE CASCADE` foreign keys, which need no privilege on those tables) |
| Enqueue | `enqueuePortable` | `workflow_input` SI; `workflow_status` SIU |
| Send a message | `send` | `notifications` SI; `workflow_status` SU on schema 132 |
| Register a queue | `registerQueue` (after a `retrieveQueue` read) | `queues` SIU |
| Delete a queue | `deleteQueue` | `queues` SD |
| Create a schedule | `createSchedule` | `workflow_schedules` SI |
| Pause, resume or edit a schedule | `pauseSchedule`, `resumeSchedule`, `updateSchedule` | `workflow_schedules` SU |
| Delete a schedule | `deleteSchedule` | `workflow_schedules` SD |
| Trigger a schedule | `triggerSchedule` | `application_versions` S; `workflow_input` SI; `workflow_schedules` S; `workflow_status` SIU |
| Backfill a schedule | `backfillSchedule` | `application_versions` S; `workflow_input` SI; `workflow_schedules` S; `workflow_status` SI on schema 132 |

Limits of the measurement: the call table was run on schema 125 and 132 only. For `send` the research found a difference (schema 125 needed no update on `workflow_status`, 132 did), and for `backfillSchedule` the opposite on `workflow_status` (125 needed `U` as well, 132 did not). The app refuses actions below schema 126. For the other schemas the contract suite (`tests/store/write-contract.test.ts`) runs every action of the app under exactly this set, at each schema from 126 to 142 that has a client, with that client; the per-action table above was not measured again. The union above is the set to grant. Paths the fixtures did not exercise (workflows with thousands of children, queue partitions, external storage) are not covered, and only the TypeScript client was run for the write role.

## When the DBOS schema grows

A grant on existing tables does not reach a table that a later DBOS migration creates (measured: `external_objects` at schema 131). A table the app needs that nobody granted fails the connection check naming the table and privilege. Two ways to deal with it:

- Re-run the grants after each DBOS upgrade that the app supports; or
- Set default privileges before the migration. The statement must name the role that runs the DBOS migrations, or it has no effect on the tables that role creates:

  `ALTER DEFAULT PRIVILEGES FOR ROLE <the role that runs DBOS migrations> IN SCHEMA dbos GRANT SELECT ON TABLES TO dbosui_ro`

  This grants every table a future migration adds, including ones the app never reads, so it is opt-in and not part of the contract.

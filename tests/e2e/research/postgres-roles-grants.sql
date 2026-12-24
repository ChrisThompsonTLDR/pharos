-- Copied verbatim from the Postgres grants research, the only source of the expected grants in the tests.
-- Branch:  origin/research/postgres-roles
-- Commit:  8536d40fe10f33a010f2e500a14d6994d7bdad1d
-- File:    docs/research/postgres-versions-and-role-grants.md
-- Blocks:  "### 2.4 The grants (read-only role)" and "### 3.3 The grants (write role), and what they replace"
-- Do not edit the SQL below to make a test pass; change it only by copying a newer commit of the research.

-- 2.4 read-only role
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

-- 3.3 write role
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

-- Up Migration
-- DBOS gives a schedule trigger no request key, so one trigger per request id is enforced here.
-- A partial index only: the hash chain and the append-only guard are untouched.
CREATE UNIQUE INDEX audit_log_trigger_once_idx ON audit_log ((parameters ->> 'requestId'))
  WHERE action = 'schedule_trigger' AND outcome = 'attempted';

-- Down Migration
DROP INDEX audit_log_trigger_once_idx;

-- Up Migration
ALTER TABLE audit_log ADD COLUMN actor_id bigint;
ALTER TABLE audit_log ADD COLUMN parent_entry_id bigint;
ALTER TABLE audit_log ADD COLUMN chain_seq bigint;
ALTER TABLE audit_log ADD COLUMN row_hash bytea;

CREATE INDEX audit_log_actor_idx ON audit_log (actor, occurred_at DESC, id DESC);
CREATE INDEX audit_log_actor_id_idx ON audit_log (actor_id, occurred_at DESC, id DESC) WHERE actor_id IS NOT NULL;
CREATE INDEX audit_log_action_idx ON audit_log (action, occurred_at DESC, id DESC);
CREATE INDEX audit_log_parent_idx ON audit_log (parent_entry_id) WHERE parent_entry_id IS NOT NULL;
CREATE UNIQUE INDEX audit_log_chain_seq_idx ON audit_log (chain_seq) WHERE chain_seq IS NOT NULL;

-- A foreign key is checked with SELECT ... FOR KEY SHARE as the table owner, which needs UPDATE,
-- and the owner has none below. Rows are never deleted, so a plain read in a trigger is enough.
CREATE FUNCTION audit_log_check_parent() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  parent audit_log%ROWTYPE;
BEGIN
  IF NEW.parent_entry_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.parent_entry_id = NEW.id THEN
    RAISE EXCEPTION 'audit entry % cannot be its own summary', NEW.id USING ERRCODE = '23000';
  END IF;
  SELECT * INTO parent FROM audit_log WHERE id = NEW.parent_entry_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the summary entry % does not exist', NEW.parent_entry_id USING ERRCODE = '23503';
  END IF;
  IF parent.parent_entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'entry % is itself a detail entry and cannot be a summary', parent.id USING ERRCODE = '23000';
  END IF;
  IF parent.connection_id IS DISTINCT FROM NEW.connection_id THEN
    RAISE EXCEPTION 'a detail entry must belong to the same connection as its summary' USING ERRCODE = '23000';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER audit_log_parent_check
  BEFORE INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_check_parent();

-- Tamper evidence. Every new row carries sha256(previous row hash || the row's own fields), so an
-- edit or a delete in the middle of the log breaks the chain at that row. Rows written before this
-- migration have no hash: the chain starts at the first row written after it.
CREATE FUNCTION audit_log_canonical(r audit_log) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_array(
    r.id, to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), r.actor,
    r.actor_id, r.actor_role, r.action, r.connection_id, r.connection_name, r.target_ids,
    r.parameters, r.outcome, r.message, r.parent_entry_id, r.chain_seq
  )::text
$$;

CREATE FUNCTION audit_log_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  previous audit_log%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('dbos-ui audit_log chain'));
  SELECT * INTO previous FROM audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq DESC LIMIT 1;
  NEW.chain_seq := COALESCE(previous.chain_seq, 0) + 1;
  NEW.row_hash := sha256(
    COALESCE(previous.row_hash, ''::bytea) || convert_to(audit_log_canonical(NEW), 'UTF8')
  );
  RETURN NEW;
END
$$;

CREATE TRIGGER audit_log_zz_chain
  BEFORE INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_chain();

-- The role that runs the app owns the table. Take its own UPDATE, DELETE and TRUNCATE away so the
-- privilege check refuses a change before the trigger is reached.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM CURRENT_USER;

-- Down Migration
GRANT UPDATE, DELETE, TRUNCATE ON audit_log TO CURRENT_USER;
DROP TRIGGER audit_log_zz_chain ON audit_log;
DROP FUNCTION audit_log_chain();
DROP FUNCTION audit_log_canonical(audit_log);
DROP TRIGGER audit_log_parent_check ON audit_log;
DROP FUNCTION audit_log_check_parent();
DROP INDEX audit_log_chain_seq_idx;
DROP INDEX audit_log_parent_idx;
DROP INDEX audit_log_action_idx;
DROP INDEX audit_log_actor_id_idx;
DROP INDEX audit_log_actor_idx;
ALTER TABLE audit_log DROP COLUMN row_hash;
ALTER TABLE audit_log DROP COLUMN chain_seq;
ALTER TABLE audit_log DROP COLUMN parent_entry_id;
ALTER TABLE audit_log DROP COLUMN actor_id;

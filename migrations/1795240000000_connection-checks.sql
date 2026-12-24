-- Up Migration
ALTER TABLE connections
  ADD COLUMN check_result jsonb,
  ADD COLUMN checked_at timestamptz,
  ADD CONSTRAINT connections_check_pair CHECK ((check_result IS NULL) = (checked_at IS NULL));

-- Down Migration
ALTER TABLE connections
  DROP CONSTRAINT connections_check_pair,
  DROP COLUMN checked_at,
  DROP COLUMN check_result;

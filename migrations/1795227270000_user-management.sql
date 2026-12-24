-- Up Migration
ALTER TABLE users
  ADD COLUMN source text NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'oidc')),
  ADD COLUMN disabled_at timestamptz;

UPDATE users SET source = 'oidc' WHERE oidc_issuer IS NOT NULL;

ALTER TABLE users
  ADD CONSTRAINT users_source_identity_check CHECK ((source = 'oidc') = (oidc_issuer IS NOT NULL));

-- Down Migration
ALTER TABLE users
  DROP CONSTRAINT users_source_identity_check,
  DROP COLUMN disabled_at,
  DROP COLUMN source;

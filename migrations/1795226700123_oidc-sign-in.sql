-- Up Migration
ALTER TABLE users
  ALTER COLUMN password_hash DROP NOT NULL,
  ADD COLUMN oidc_issuer text,
  ADD COLUMN oidc_subject text,
  ADD CONSTRAINT users_credential_check CHECK (
    (password_hash IS NOT NULL AND oidc_issuer IS NULL AND oidc_subject IS NULL)
    OR (password_hash IS NULL AND oidc_issuer IS NOT NULL AND oidc_subject IS NOT NULL)
  ),
  ADD CONSTRAINT users_oidc_identity_key UNIQUE (oidc_issuer, oidc_subject);

CREATE TABLE oidc_flows (
  flow_hash bytea PRIMARY KEY,
  state text NOT NULL,
  nonce text NOT NULL,
  code_verifier text NOT NULL,
  next_path text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX oidc_flows_created_at_idx ON oidc_flows (created_at);

-- Down Migration
DROP TABLE oidc_flows;
DELETE FROM users WHERE password_hash IS NULL;
ALTER TABLE users
  DROP CONSTRAINT users_oidc_identity_key,
  DROP CONSTRAINT users_credential_check,
  DROP COLUMN oidc_subject,
  DROP COLUMN oidc_issuer,
  ALTER COLUMN password_hash SET NOT NULL;

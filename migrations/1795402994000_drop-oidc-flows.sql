-- Up Migration
-- An OIDC sign-in in progress now lives only in a sealed cookie (docs/security-review.md, S-OIDC-3).
DROP TABLE oidc_flows;

-- Down Migration
CREATE TABLE oidc_flows (
  flow_hash bytea PRIMARY KEY,
  state text NOT NULL,
  nonce text NOT NULL,
  code_verifier text NOT NULL,
  next_path text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX oidc_flows_created_at_idx ON oidc_flows (created_at);

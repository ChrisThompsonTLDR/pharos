-- Up Migration
CREATE TABLE store_meta (
  key text PRIMARY KEY,
  value text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO store_meta (key, value) VALUES ('store_created', 'true');

-- Down Migration
DROP TABLE store_meta;

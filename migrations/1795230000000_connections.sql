-- Up Migration
CREATE TABLE connections (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL CHECK (name <> '' AND name = btrim(name) AND char_length(name) <= 64),
  read_url_encrypted text,
  write_url_encrypted text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX connections_name_key ON connections (lower(name));

-- A signed-in user's choice is keyed to users.id, so a deleted user takes it along and a
-- recreated username starts with none. insecure-no-auth has no users row: its one shared
-- choice is the single row with anonymous = true.
CREATE TABLE active_connections (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint REFERENCES users (id) ON DELETE CASCADE,
  anonymous boolean NOT NULL DEFAULT false,
  connection_id bigint NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
  CHECK (anonymous = (user_id IS NULL))
);

CREATE UNIQUE INDEX active_connections_user_key ON active_connections (user_id);
CREATE UNIQUE INDEX active_connections_anonymous_key ON active_connections (anonymous)
  WHERE anonymous;

-- Down Migration
DROP TABLE active_connections;
DROP TABLE connections;

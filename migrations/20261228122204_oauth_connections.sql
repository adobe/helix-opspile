-- The agents (MCP clients) a person let act as them (src/oauth.js; docs/ARCHITECTURE.md,
-- "Connected agents"): a row per approval, made with it, which its code or device sign-in and then
-- its tokens belong to. Ending one deletes its row, and everything of it goes along (CASCADE).
CREATE TABLE oauth_connections (
  id TEXT PRIMARY KEY,                -- random, never used again, and gives no access: the list's
  client TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  person INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  via TEXT,                           -- redirect | device; NULL: from before this table, unknown
  host TEXT,                          -- redirect: the host its key went to
  city TEXT,                          -- device: roughly where it was started
  country TEXT,
  created_at TEXT NOT NULL            -- the approval; with `via` NULL, that or earlier
);
CREATE INDEX oauth_connections_person ON oauth_connections(person);
-- From before, a client's sign-ins by one person cannot be told apart: they are one connection.
CREATE UNIQUE INDEX oauth_connections_before ON oauth_connections(client, person) WHERE via IS NULL;

ALTER TABLE oauth_codes ADD COLUMN connection TEXT REFERENCES oauth_connections(id) ON DELETE CASCADE;
ALTER TABLE oauth_devices ADD COLUMN connection TEXT REFERENCES oauth_connections(id) ON DELETE CASCADE;
ALTER TABLE oauth_tokens ADD COLUMN connection TEXT REFERENCES oauth_connections(id) ON DELETE CASCADE;
CREATE INDEX oauth_tokens_connection ON oauth_tokens(connection);

INSERT INTO oauth_connections (id, client, person, created_at)
  SELECT lower(hex(randomblob(16))), client, person, MIN(created_at)
  FROM oauth_tokens GROUP BY client, person;
UPDATE oauth_tokens SET connection = (SELECT c.id FROM oauth_connections c
  WHERE c.client = oauth_tokens.client AND c.person = oauth_tokens.person);

-- The Worker from before this migration still runs for a while, and issues tokens (a refresh too)
-- without a connection; so does this one for a code or a device sign-in that one approved. They
-- join that client's and person's connection from before, made now where there is none, so that no
-- token is ever outside one.
CREATE TRIGGER oauth_tokens_before AFTER INSERT ON oauth_tokens WHEN NEW.connection IS NULL
BEGIN
  INSERT INTO oauth_connections (id, client, person, created_at)
    SELECT lower(hex(randomblob(16))), NEW.client, NEW.person, NEW.created_at
    WHERE NOT EXISTS (SELECT 1 FROM oauth_connections
      WHERE client = NEW.client AND person = NEW.person AND via IS NULL);
  UPDATE oauth_tokens SET connection = (SELECT id FROM oauth_connections
      WHERE client = NEW.client AND person = NEW.person AND via IS NULL)
    WHERE hash = NEW.hash;
END;

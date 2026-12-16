-- Personal MCP servers (src/agent/personal.js, src/personaladmin.js): a person's own, which a
-- thread agent gets only by a grant of that person, to one thread for a day (tool_requests,
-- `approvers` 'person:<id>'), and calls only while it answers that person's sidebar message.
-- The agents act as the person at the server. Kept as `mcp_servers` keeps a team's (migrations
-- 0023, 0034): request headers sealed with TOKEN_KEY, or an OAuth grant (src/agent/mcpoauth.js,
-- the same `oauth*` columns). `person` is whose it is; only they see and change it.
CREATE TABLE person_mcp_servers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person INTEGER NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  name TEXT NOT NULL,                 -- scripts call it as mcp__<name>_as_<handle>
  url TEXT NOT NULL,                  -- https:// Streamable HTTP endpoint
  description TEXT,
  headers TEXT,                       -- sealed JSON, as mcp_servers.headers
  header_names TEXT,
  allow TEXT,                         -- tool names the agents may call, comma-separated; empty: all
  enabled INTEGER NOT NULL DEFAULT 1,
  auth TEXT NOT NULL DEFAULT 'headers' CHECK (auth IN ('headers', 'oauth')),
  oauth TEXT,
  oauth_pending TEXT,
  oauth_state TEXT,
  oauth_by TEXT,
  oauth_at TEXT,
  oauth_expires_at TEXT,
  oauth_refreshed_at TEXT,
  oauth_lock TEXT,
  oauth_error TEXT,
  tools TEXT,
  checked_at TEXT,
  check_error TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (person, name)
);
CREATE INDEX person_mcp_servers_oauth_state ON person_mcp_servers (oauth_state);

-- The GitHub Apps (migration 0025) are of two kinds: `read`, the one the global github server
-- reads with as its installations (src/github.js), and `write`, whose installations let people
-- connect their own GitHub account (a user access token, src/agent/githubuser.js): it reads and
-- writes what both the app and the person may.
ALTER TABLE github_apps ADD COLUMN kind TEXT NOT NULL DEFAULT 'read' CHECK (kind IN ('read', 'write'));

-- A person's GitHub account, connected through the write app: a user access token and its
-- refresh token, sealed with TOKEN_KEY, refreshed one at a time (`refresh_lock`), as the
-- FluffyJaws grant is (mcp_global_grants). Their personal github server (src/agent/personal.js)
-- acts as them.
CREATE TABLE github_user_grants (
  person INTEGER PRIMARY KEY REFERENCES people (id) ON DELETE CASCADE,
  app_id INTEGER,                     -- the write app it was granted by (github_apps.id)
  tokens TEXT,                        -- sealed JSON: { access_token, refresh_token, token_type }
  login TEXT,                         -- the GitHub account, as GitHub says it
  github_id INTEGER,
  name TEXT,
  connected_at TEXT,
  expires_at TEXT,                    -- the access token's expiry (null: it does not expire)
  refresh_expires_at TEXT,            -- the refresh token's
  refreshed_at TEXT,
  refresh_lock TEXT,                  -- until when one agent refreshes it
  pending TEXT,                       -- a sign-in under way, sealed
  pending_state TEXT,                 -- the SHA-256 of its `state`
  error TEXT                          -- why the grant stopped working
);
CREATE INDEX github_user_grants_state ON github_user_grants (pending_state);

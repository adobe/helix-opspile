-- Device sign-ins of MCP clients (RFC 8628; src/oauth.js): one a machine without a browser started
-- and polls for, until a person typed its code and approved or denied it. Neither code is here,
-- only hashes. The row goes when its tokens are issued, or (cron) once it ran out.
CREATE TABLE oauth_devices (
  hash TEXT PRIMARY KEY,              -- SHA-256 of the device code, which the machine polls with
  user_hash TEXT NOT NULL UNIQUE,     -- HMAC (TOKEN_KEY) of the code the person types: that one is
                                      -- short enough to find from a bare hash
  client TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  scope TEXT,
  resource TEXT,
  city TEXT,                          -- roughly where it was started from, as Cloudflare has it
  country TEXT,                       -- ISO 3166-1 alpha-2
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  polled_at TEXT,                     -- the last poll that was not too soon
  approved INTEGER,                   -- 1 approved, 0 denied, NULL while nobody decided
  person INTEGER REFERENCES people(id) ON DELETE CASCADE  -- who decided, and whom the tokens are for
);

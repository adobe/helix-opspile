-- The signals database (env.SIGNALS, `helix-opspile-signals`): a D1 database of its own, apart
-- from the inbox's, since what it is asked (feeds polled every few minutes, an hour's counts over
-- weeks, the agents' own SQL) would compete with the inbox's reads. src/signals.js;
-- docs/ARCHITECTURE.md, "Signals".
--
-- A source is a team's or a customer's (`scope`: `team:<slug>`, `org:<slug>`; the admin team's
-- are everyone's): an alert channel of its own (`kind` channel: `channel` the platform's
-- `source:tenant:channel_id`, `include` the bots' messages or all), or a connector polled over
-- HTTPS (`statuspage`: an Atlassian Statuspage's base address; `rss`: an RSS or Atom feed). A
-- poll holds the source's lease (`lease`, `leased_until`), and writes what it read only as the
-- one that holds it: `cursor` (a channel's last message read, `<at>|<id>`), `etag` and
-- `modified` (a feed's conditional GET), `polled_at`. A failed poll writes `failed_at` and
-- `error`, and nothing else: its items stay, the cursor stays.
CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('channel', 'statuspage', 'rss')),
  name TEXT NOT NULL,
  url TEXT,
  channel TEXT,
  include TEXT NOT NULL DEFAULT 'bots' CHECK (include IN ('bots', 'all')),
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  cursor TEXT,
  etag TEXT,
  modified TEXT,
  polled_at TEXT,
  failed_at TEXT,
  error TEXT,
  lease TEXT,
  leased_until TEXT
);
CREATE INDEX sources_scope ON sources(scope);
CREATE UNIQUE INDEX sources_channel ON sources(scope, channel) WHERE channel IS NOT NULL;
CREATE UNIQUE INDEX sources_url ON sources(scope, url) WHERE url IS NOT NULL;

-- What a source said: a channel's message, a Statuspage's incident, a feed's entry, by its `ref`
-- there (a message id, an incident id, an entry's guid), written again as it changes (an
-- incident's updates, its end). `grp` is what bursts are counted by: a channel's inbox entry (an
-- alert thread holds every firing of one alert), else the item itself. Kept KEEP_DAYS (90) by
-- `at`.
CREATE TABLE items (
  source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  grp TEXT NOT NULL,
  at TEXT NOT NULL,
  ends_at TEXT,
  kind TEXT NOT NULL,
  service TEXT,
  title TEXT,
  body TEXT,
  url TEXT,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (source, ref)
);
CREATE INDEX items_at ON items(at);
CREATE INDEX items_grp ON items(source, grp, at);

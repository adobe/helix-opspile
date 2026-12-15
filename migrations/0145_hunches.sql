-- Hunch Engineering (src/hunches.js, docs/ARCHITECTURE.md "Hunch Engineering"): a hunch is a
-- problem that several customers seem to have at once, or that one change seems to have caused
-- for several: threads of three customers or more whose reports came close together and say alike
-- things (`via` burst), or whose problems read alike over a longer time (`via` cause), that Clef
-- said have one cause (`p`). Its threads are `hunch_threads`, by inbox entry; the cron finds them
-- (`hunch_runs`, one run at a time), people decide (`status`), the agents of its hubs (a vendor's
-- or Adobe's own thread in it) and of its threads are told, and the hub agents may tell the
-- threads' agents (`agent_tells`).
--
-- `status`: open (found; shown while Clef's `p` is HUNCH_P or more), confirmed (a person said it
-- is one problem), dismissed (a person said it is not: the cron neither adds to it nor finds it
-- again), resolved (over: the cron adds nothing to it). `updated_at` is the version a person's
-- write names. `changes` is what the change feed (src/changes.js) had just before it started,
-- `changes_at` when it was read; null until a read that every backend answered.
CREATE TABLE hunches (
  id TEXT PRIMARY KEY,
  via TEXT NOT NULL CHECK (via IN ('burst', 'cause')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'dismissed', 'resolved')),
  p REAL,
  asked_members INTEGER NOT NULL DEFAULT 0,
  central TEXT,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  orgs INTEGER NOT NULL DEFAULT 0,
  facts TEXT,
  changes TEXT,
  changes_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  note TEXT
);
CREATE INDEX hunches_status ON hunches(status, last_at DESC);

-- A hunch's threads, by inbox entry. `hub` a vendor's or Adobe's own thread; `score` its
-- similarity to the others (centred, cosine); `p` Clef's that it is part of the hunch, null until
-- Clef answered (a failure is no answer); `told_at` when its agent and the hubs' were told;
-- `dismissed_at` a person's "not part of it", which the cron keeps.
CREATE TABLE hunch_threads (
  hunch TEXT NOT NULL REFERENCES hunches(id) ON DELETE CASCADE,
  entry TEXT NOT NULL,
  org TEXT NOT NULL,
  hub INTEGER NOT NULL DEFAULT 0,
  score REAL,
  p REAL,
  asked_at TEXT,
  added_at TEXT NOT NULL,
  told_at TEXT,
  dismissed_by TEXT,
  dismissed_at TEXT,
  PRIMARY KEY (hunch, entry)
);
CREATE INDEX hunch_threads_entry ON hunch_threads(entry);

-- The cron's lease: one run at a time (`leased_until`, `run`), at most one an hour
-- (`finished_at`), the problems' pass every few hours (`cause_at`).
CREATE TABLE hunch_runs (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  run TEXT,
  leased_until TEXT,
  started_at TEXT,
  finished_at TEXT,
  cause_at TEXT,
  result TEXT
);
INSERT INTO hunch_runs (id) VALUES (1);

-- What a hub's agent (or a knowledge base's, for a person on its team) told another thread's
-- agent (src/agent/tell.js): who, to which entry, about which hunch, the words, when.
CREATE TABLE agent_tells (
  id TEXT PRIMARY KEY,
  from_agent TEXT NOT NULL,
  person TEXT,
  to_entry TEXT NOT NULL,
  hunch TEXT,
  text TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX agent_tells_from ON agent_tells(from_agent, at);
CREATE INDEX agent_tells_to ON agent_tells(to_entry, at);

-- A link between a hub's thread and a customer's (src/threadlinks.js): shown only where Clef
-- said so, never by the vectors alone.
ALTER TABLE thread_links ADD COLUMN hub INTEGER NOT NULL DEFAULT 0;

-- The agents' Hunch Engineering tools (src/agent/agenttools.js `hunches`) are on for every ops
-- team, as for every new one: list_hunches, query_changes, and in a hub's thread
-- tell_thread_agent.
INSERT OR IGNORE INTO agent_tool_switches (tool, scope, target, enabled, changed_by, changed_at)
  SELECT 'hunches', 'team', slug, 1, 'migration 0145', '2026-12-10T00:00:00Z' FROM teams;

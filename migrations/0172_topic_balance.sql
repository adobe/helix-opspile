-- The balance engine (docs/TOPIC-TAXONOMY.md, "Balance"; src/topicbalance.js): after each weekly
-- topic map's split, in the same job, proposals that move each level of the tree (the areas, an
-- area's topics, a topic's parts) toward about twelve items of even size. Proposals only: the
-- cron writes no file of them. A proposal that two maps in a row make, that nobody dismissed and
-- whose paths nothing has open, is `proposed`: what the prepared decisions' cron picks up.

-- A row per proposal per map. `key` names the proposal the same way every map (`balance:merge:`
-- and the paths, sorted, joined by `+`; `balance:split:<path>`; `balance:split-area:<path>`), so
-- that a prepared change of it holds while the maps keep proposing it. `kind` merge, split or
-- split-area; `level` the parent path of the items it changes ('' for the areas), `depth` theirs;
-- `path` the item split, or the one merged into (`into_path`); `from_paths` (JSON) the merged
-- ones; `parts` (JSON `[{ threads, customers, keys }]`) a split's, thread keys only, never titles;
-- `threads` and `customers` its counts; `siblings` the items of the level, `target` the level's
-- threads over twelve, `pressure` and `score` (src/topicbalance.js); `before` and `after` (JSON
-- `{ n, cv, gini, cost }`) the level's evenness without and with it; `why` (JSON) its reasons.
-- `state`: once (not proposed by the map before), waiting (a split or a merge of its paths is
-- open), no (dismissed, or a path changed since the read: for this map only), proposed, stale (a
-- newer map balanced since: its proposals, or none, are what stands). The rows of the maps before
-- the previous one are deleted.
CREATE TABLE topic_balance (
  map INTEGER NOT NULL,
  key TEXT NOT NULL,
  kind TEXT NOT NULL,
  level TEXT NOT NULL,
  depth INTEGER NOT NULL,
  path TEXT NOT NULL,
  into_path TEXT,
  from_paths TEXT,
  parts TEXT,
  threads INTEGER NOT NULL DEFAULT 0,
  customers INTEGER NOT NULL DEFAULT 0,
  siblings INTEGER NOT NULL DEFAULT 0,
  target REAL,
  pressure REAL,
  score REAL,
  before TEXT,
  after TEXT,
  why TEXT,
  state TEXT NOT NULL,
  outcome TEXT,
  found_at TEXT NOT NULL,
  PRIMARY KEY (map, key)
);
CREATE INDEX topic_balance_state ON topic_balance (state, map);
CREATE INDEX topic_balance_key ON topic_balance (key);

-- The maps whose balance ran (its batch), with how many proposals they made, none too: what
-- stands is the newest's, so a map that proposes nothing leaves no older map's proposals standing.
-- The rows of the maps before the previous one are deleted.
CREATE TABLE topic_balance_runs (
  map INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  proposals INTEGER NOT NULL DEFAULT 0
);

-- The proposals a person dismissed on the Topics page (POST /api/topics/balance/dismiss), by key:
-- kept, so that no map proposes them again. `by` the person's email.
CREATE TABLE topic_balance_dismissed (
  key TEXT PRIMARY KEY,
  by TEXT NOT NULL,
  at TEXT NOT NULL
);

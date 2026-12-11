-- Drafts from the cron (docs/ARCHITECTURE.md, "Labels and facts"; src/topicdrafts.js): each weekly
-- topic map is reconciled with the topic files, its clusters that match no file proposed as draft
-- topics, and the drafts the cron wrote that no cluster matched for STALE_MAPS maps removed.

-- Each topic path's centre and counts, as the last map that matched it found them. `centre` is
-- the mean of its cluster's threads' vectors as they are stored (src/trends.js packVectors), not
-- centred: a map's mean is taken away from both before two are compared, so one map's centre
-- compares with the next's. `threads` and `customers` are counts of that cluster, never who.
-- `missed` counts the maps in a row that had no cluster of it, each map once (`missed_map`, the
-- last one counted). A draft the cron wrote has its row before its file, so that a map
-- reconciled meanwhile matches it. `removing` is set while the cron removes a stale draft: no
-- follow of the path is taken while it is (src/follows.js), and a compile leaves it alone, as it
-- is no row of `areas`. `removed_at` once its file is deleted; the row goes when the compile has
-- taken the path out of `areas`.
CREATE TABLE topic_centres (
  path TEXT PRIMARY KEY,
  centre TEXT,
  threads INTEGER NOT NULL DEFAULT 0,
  customers INTEGER NOT NULL DEFAULT 0,
  map INTEGER,
  matched_at TEXT,
  missed INTEGER NOT NULL DEFAULT 0,
  missed_map INTEGER,
  removing TEXT,
  removed_at TEXT
);

-- The clusters of a map that matched no file: `kind` topic (an area's), team (one team's concern,
-- src/topicmap.js areaTopics, routed to that team's knowledge base) or product (one product's: a
-- Feature proposed, never written). `threads` and `others` are thread keys (its most typical
-- first, and the area's others Clef's check asks), never titles. `state`: once (no cluster of
-- the map before), new, named, checked, writing, written, matched (a file had it after all), no
-- (Clef's check, or the namer's name, said no: for this map only), proposed (a product's).
-- `claimed_at` holds a check or a write for CLAIM_MS. The newest map's rows are worked on; those
-- of the maps before the previous one are deleted.
CREATE TABLE topic_candidates (
  map INTEGER NOT NULL,
  cluster INTEGER NOT NULL,
  area TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT,
  team TEXT,
  threads TEXT NOT NULL,
  others TEXT,
  customers INTEGER NOT NULL DEFAULT 0,
  centre TEXT,
  name TEXT,
  what TEXT,
  path TEXT,
  state TEXT NOT NULL,
  claimed_at TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  outcome TEXT,
  found_at TEXT NOT NULL,
  PRIMARY KEY (map, cluster)
);
CREATE INDEX topic_candidates_state ON topic_candidates (state, claimed_at);

-- Every file under areas/ the cron wrote (`draft`) or removed (`remove`): what the knowledge
-- base agent's review starts from (stage 5 of docs/TOPIC-TAXONOMY.md). The row is written before
-- the file is; `done_at` (and `commit_id`, where it is known) once the file is written.
CREATE TABLE topic_writes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team TEXT NOT NULL,
  path TEXT NOT NULL,
  action TEXT NOT NULL,
  map INTEGER,
  at TEXT NOT NULL,
  commit_id TEXT,
  done_at TEXT
);
CREATE INDEX topic_writes_path ON topic_writes (path, team);
CREATE INDEX topic_writes_done ON topic_writes (done_at);

-- The maps the cron reconciled (src/topicdrafts.js reconcileMap): the mean of the map's vectors as
-- stored, which centres are compared in, and what the reconcile found, counted (no names).
CREATE TABLE topic_reconciles (
  map INTEGER PRIMARY KEY,
  mean TEXT,
  at TEXT NOT NULL,
  report TEXT
);

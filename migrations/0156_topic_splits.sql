-- Splitting (docs/ARCHITECTURE.md, "Labels and facts"; src/topicsplit.js): after each weekly topic
-- map's reconcile, the confirmed areas and topics that are too big or too spread out, and the
-- catalog's technologies with as many threads, have their threads clustered into two to four
-- parts. A topic's parts are candidates of `topic_candidates` (kind `split`, `area` and `target`
-- the topic's path), named, checked and written as drafts under it by the cron's writer; a
-- technology's are proposed Features (kind `feature`, `target` the technology), never written.

-- Each path a map tried to split, and what came of it: `kind` topic (an area's or a topic's path)
-- or tech (a technology's id), `threads` and `customers` how many it had of the last 26 weeks
-- (never which), `share` of its parent's, `cohesion`, `why` the reasons (JSON: share, threads,
-- cohesion, covered), `k` the parts it split into (null for none), `agree` the least Jaccard of a
-- part across the seeds, `apart` the nearest two parts' centres, `tried` what each number of parts
-- did (JSON). The parts are rows of `topic_candidates` of the same map. The rows of the maps before
-- the previous one are deleted.
CREATE TABLE topic_splits (
  map INTEGER NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  threads INTEGER NOT NULL DEFAULT 0,
  customers INTEGER NOT NULL DEFAULT 0,
  share REAL,
  cohesion REAL,
  why TEXT NOT NULL,
  k INTEGER,
  agree REAL,
  apart REAL,
  tried TEXT,
  found_at TEXT NOT NULL,
  PRIMARY KEY (map, kind, path)
);

-- The path a draft the cron wrote is a part of (its parent, split), null for one of a cluster: a
-- split stays open while a part of it is being written or is a draft, and is not proposed again
-- once a person dismissed a part of it and confirmed none (src/topicsplit.js OPEN_SPLIT).
ALTER TABLE topic_writes ADD COLUMN split TEXT;
CREATE INDEX topic_writes_split ON topic_writes (split) WHERE split IS NOT NULL;
CREATE INDEX topic_candidates_area ON topic_candidates (area, kind);

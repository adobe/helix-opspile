-- The Topics page on the tree (docs/ARCHITECTURE.md, "Topic maps", "Trends"; src/topicpage.js):
-- what the page reads that the cron did not keep before.

-- Clef's check of a candidate (src/topicdrafts.js checkCandidates), by the path it was named:
-- `own` and `others` as `yes/asked` of its own most typical threads and of its area's others.
-- Kept apart from `topic_candidates`, whose rows go two maps later and whose `outcome` the writer
-- overwrites, so a draft shows its check for as long as it is a draft. A move or a merge on the
-- page takes it along, as the centre.
CREATE TABLE topic_checks (
  path TEXT PRIMARY KEY,
  map INTEGER NOT NULL,
  cluster INTEGER NOT NULL,
  own TEXT NOT NULL,
  others TEXT NOT NULL,
  pass INTEGER NOT NULL,
  at TEXT NOT NULL
);

-- Which file each cluster of a cron map matched in the reconcile (src/topicdrafts.js
-- reconcileMap): by Clef's answers, by its centre, or inside it (`covered`). What an address of a
-- cluster from before (`topic:<n>`) is read as on the Topics page, which shows the files now. Kept
-- as long as the map is (the newest five).
CREATE TABLE topic_matches (
  map INTEGER NOT NULL,
  cluster INTEGER NOT NULL,
  path TEXT NOT NULL,
  by TEXT NOT NULL,
  score REAL,
  PRIMARY KEY (map, cluster)
);

-- When what Clef is asked changed, team by team (src/catalog.js storeCatalog): a row each time a
-- compile stores a catalog or a tree whose questions differ from the team's row before (`tech`
-- and `areas` a hash of the enabled technologies' and the confirmed topics' ids and questions).
-- The trends mark those weeks, so that a change of the taxonomy is not read as a trend. A log:
-- nothing reads it to decide anything.
CREATE TABLE taxonomy_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team TEXT NOT NULL,
  at TEXT NOT NULL,
  commit_id TEXT,
  tech TEXT,
  areas TEXT
);
CREATE INDEX taxonomy_changes_team ON taxonomy_changes (team, id);
CREATE INDEX taxonomy_changes_at ON taxonomy_changes (at);

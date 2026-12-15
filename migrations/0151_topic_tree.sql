-- The topic tree (docs/ARCHITECTURE.md, "Labels and facts"; src/areas.js): an area's file at
-- areas/<area>.md (type Area) and, under it, topics at areas/<area>/<topic>.md and their parts at
-- areas/<area>/<topic>/<part>.md (type Topic). A row's id is the file's path without areas/ and
-- .md (`cdn`, `cdn/purge-and-stale-cache`), so today's areas are the tree's top level as they are.
-- An area or topic without a status is confirmed: the rows from before are.
ALTER TABLE areas ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed'; -- draft | confirmed | dismissed | retired
ALTER TABLE areas ADD COLUMN parent TEXT;                               -- the path above it; none for an area
ALTER TABLE areas ADD COLUMN depth INTEGER NOT NULL DEFAULT 1;          -- 1 an area, 2 a topic, 3 a part
ALTER TABLE areas ADD COLUMN confirmed_by TEXT;                         -- the file's `confirmed: { by, at, via }`
ALTER TABLE areas ADD COLUMN confirmed_at TEXT;
ALTER TABLE areas ADD COLUMN confirmed_via TEXT;
CREATE INDEX areas_parent ON areas (parent);

-- The paths topics had before (a file's `moved_from`), per team, as tech_moves is for the catalog:
-- when a move is new, the compile rewrites what D1 keeps under the old path once (the follows of
-- kind `area`, thread_areas), and the names of labels from before are read through it.
CREATE TABLE topic_moves (
  team TEXT NOT NULL,
  old TEXT NOT NULL,
  topic TEXT NOT NULL,
  PRIMARY KEY (team, old)
);
CREATE INDEX topic_moves_old ON topic_moves (old);

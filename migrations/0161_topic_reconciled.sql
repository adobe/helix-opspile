-- A Rebuild on the Topics page that proposes topics, as the weekly cron does (docs/ARCHITECTURE.md,
-- "Topic maps"; docs/STATE-MACHINES.md, "Topic rebuild"; src/topicrebuild.js).
--
-- `reconciled_at`: when the map's turn to be reconciled with the topic files and split was taken
-- (src/topicmap.js claimReconcile), in one statement only while no map was reconciled in the last
-- MIN_RECONCILE_GAP; null for a map that only shows. What the reads of "the cron's map" read now
-- (src/topicdrafts.js previousOf, proposeTopics; src/topicpage.js), and what the cron's weekly
-- build counts from. The cron reconciled each of its own maps, and only those.
ALTER TABLE topic_maps ADD COLUMN reconciled_at TEXT;
UPDATE topic_maps SET reconciled_at = built_at WHERE built_by = 'cron';
CREATE INDEX topic_maps_reconciled ON topic_maps (reconciled_at);

-- A Rebuild asked for (src/topicrebuild.js askRebuild): inserted only while no other is open and
-- no map was reconciled in the last MIN_RECONCILE_GAP, then built, reconciled and split by a queue
-- job (`{ topicmap: id }`) in one invocation, where the map's vectors are at hand. `map` the map
-- it built, `done_at` when the job ended, `error` what failed. One open longer than ASK_MS is
-- let go: its job died.
CREATE TABLE topic_rebuilds (
  id INTEGER PRIMARY KEY,
  asked_by TEXT NOT NULL,
  asked_at TEXT NOT NULL,
  map INTEGER,
  done_at TEXT,
  error TEXT
);
CREATE INDEX topic_rebuilds_asked ON topic_rebuilds (asked_at);

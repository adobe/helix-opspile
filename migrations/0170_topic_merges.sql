-- A merge of a topic into one beside it in another team's knowledge base (src/topicsapi.js
-- `mergeArea`): two writes, one per knowledge base, the merged topic's file deleted first and then
-- the target written with the merged path in `moved_from`, so that the target's compile moves the
-- follows and Clef's answers of the old path (docs/models/TopicMerge.tla). A row per merged path:
-- written before the first write, with what the target's write needs of the merged file (its
-- name, status, confirmation stamp and the paths it had), as that file is gone after the first.
-- `deleted_at` once the first write landed: from then no follow of the path is taken
-- (src/follows.js), whatever a compile of an older commit puts back. `done_at` once the last
-- batch found the path in no team's `areas` and moved what was left under it, in the batch that
-- sets it. An open row whose path is deleted is a merge half done: the Topics page shows it, and
-- the merge asked again finishes it.
CREATE TABLE topic_merges (
  team TEXT NOT NULL,
  path TEXT NOT NULL,
  into_team TEXT NOT NULL,
  into_path TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  confirmed TEXT,
  moved TEXT NOT NULL DEFAULT '[]',
  by TEXT NOT NULL,
  at TEXT NOT NULL,
  deleted_at TEXT,
  done_at TEXT,
  PRIMARY KEY (team, path)
);
CREATE INDEX topic_merges_path ON topic_merges (path);

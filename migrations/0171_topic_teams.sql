-- Which team's knowledge base a topic belongs in, as Clef decides it (src/topicteams.js;
-- docs/STATE-MACHINES.md, "Topic teams"), and the move of a topic from one team's knowledge base
-- to another's ("Topic merges").

-- One decision per path, of the question it was asked on (`what`): a changed question is decided
-- again, and the Topics page shows only a decision of the question the path has now. `team` the
-- team picked, NULL while no call has answered (a failure is no answer: `error`, and `tried_at`,
-- so that the cron's runs take turns); `by` how: `clef` (its surest, at TEAM_MIN or above), `tie`
-- (the majority, as sure within TEAM_TIE) or `prior` (no team at TEAM_MIN: the majority, `prior`,
-- the team most of its threads are filed under). `runner` the next best, for the page and the
-- knowledge-base agent's review.
CREATE TABLE topic_teams (
  path TEXT PRIMARY KEY,
  what TEXT NOT NULL,
  team TEXT,
  p REAL,
  runner TEXT,
  runner_p REAL,
  prior TEXT,
  by TEXT,
  decided_at TEXT,
  tried_at TEXT NOT NULL,
  error TEXT
);

-- A topic's file moved to another team's knowledge base at the same path (Move to <team> on the
-- Topics page, src/topicsapi.js `transferArea`) is a merge across knowledge bases of the path
-- into itself, on the merge's row (`topic_merges`, `into_path` = `path`), in the merge's two
-- writes and order: its file deleted, then created in `into_team`'s. `content` is that file, as
-- read before the delete: the second write creates it, and asked again after a request died
-- between the two, the move goes on from it. NULL for a merge, whose second write needs only the
-- fields the row has.
ALTER TABLE topic_merges ADD COLUMN content TEXT;

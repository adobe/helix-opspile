-- The knowledge-base agent's review of what the cron wrote under areas/ (docs/ARCHITECTURE.md,
-- "Labels and facts"; docs/STATE-MACHINES.md, "Topic review"; src/topicreviews.js): each done row
-- of `topic_writes` that wrote a draft is reviewed once, by the agent of the knowledge base the
-- draft is in (`kb:<team>:`), in a session of its own.
--
-- The row is written before the agent is asked, in one statement with the check that the write
-- has none (`write_id` is unique besides), so a change is reviewed once. `outcome` gone: the draft
-- was no draft of the inbox's any more when its review was due (confirmed, dismissed, changed by
-- a person, or removed), ended at once and never asked. Otherwise `submitted_at` once the agent
-- took it, `ended_at` and `outcome` (done, unanswered, timeout) once it settled or MAX_REVIEW_MS
-- passed, and `note` its closing sentences (no customer, thread or person in them).
--
-- `writing` is the claim of the review's one write, taken in one statement before it and kept
-- once it may have landed; `agent_commit` the agent's own commit, if it changed anything (one a
-- review at most);
-- `changed` what it changed, a JSON list of title, question, moved and merged; `now_path` where
-- the draft is after it (a move, or the draft it was merged into); `stale` the paths whose
-- question changed, `[{ path, what }]`, whose answers are reset (`reset_at`) once D1 has
-- compiled that question, so that the backfill asks them again.
CREATE TABLE topic_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  write_id INTEGER NOT NULL,
  team TEXT NOT NULL,
  repo TEXT NOT NULL,
  path TEXT NOT NULL,
  action TEXT NOT NULL,
  commit_id TEXT,
  started_at TEXT NOT NULL,
  submitted_at TEXT,
  ended_at TEXT,
  outcome TEXT,
  note TEXT,
  error TEXT,
  writing TEXT,
  agent_commit TEXT,
  changed TEXT,
  now_path TEXT,
  stale TEXT,
  reset_at TEXT
);
CREATE UNIQUE INDEX topic_reviews_write ON topic_reviews (write_id);
CREATE INDEX topic_reviews_open ON topic_reviews (ended_at, started_at);
CREATE INDEX topic_reviews_path ON topic_reviews (team, path);

-- Clef down the topic tree (docs/ARCHITECTURE.md, "Labels and facts"; src/label.js `askDown`): a
-- thread in an area is asked about the topics under it, and one in a topic about its parts, a call
-- per level. `subtopics` is every answer about a path below the areas, `{ path: p }`, whatever Clef
-- said: a path not in it was not asked (none before this, or its call failed), so the next label
-- or the backfill asks it. NULL for a label that asked none. Those at TOPIC_MIN or above are rows
-- of thread_areas, as the areas' are, written in the same batch.
ALTER TABLE labels ADD COLUMN subtopics TEXT;

-- The backfill (src/topicbackfill.js): when the cron last queued a thread to be asked what it has
-- no answer to. It paces the queue (BACKFILL_PER_DAY a UTC day) and keeps a thread whose job is
-- under way, or failed, from being queued again within the day. No answer: the answers are in
-- labels.subtopics.
CREATE TABLE topic_backfills (
  thread TEXT PRIMARY KEY,
  queued_at TEXT NOT NULL
);
CREATE INDEX topic_backfills_queued ON topic_backfills (queued_at);

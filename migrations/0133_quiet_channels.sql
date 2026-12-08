-- The quiet experiment (QUIET in src/experiments.js, src/quiet.js): in a channel nobody who uses
-- the inbox posted in for a week, the thread agents of its `quiet` arm take no turns of their own.

-- Each channel's latest post by someone who uses the inbox (a person with a read the inbox kept,
-- `watermarks.via = 'open'`): a message of theirs, or one they posted as the opspile app from the
-- inbox (`app_posts`). Written as the posts come (noteInboxPost), only ever later; a channel is
-- quiet once its `at` is a week old, with nothing written.
CREATE TABLE inbox_posts (
  channel_id TEXT PRIMARY KEY,
  at TEXT NOT NULL,                   -- the post's time, as messages.at
  person INTEGER                      -- whose it was
);

-- The posts of the last 30 days, so that the experiment starts with its week.
INSERT INTO inbox_posts (channel_id, at, person)
SELECT channel_id, MAX(at), person FROM (
  SELECT m.channel_id, m.at, m.person FROM messages m
  WHERE m.at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days') AND m.deleted = 0
    AND m.person IN (SELECT person FROM watermarks WHERE via = 'open')
  UNION ALL
  SELECT channel_id, at, person FROM app_posts
  WHERE at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')
) GROUP BY channel_id;

-- The agents that let messages pass in a quiet channel: poked when someone who uses the inbox
-- posts there again (src/quiet.js `wake`), and cleared by the agent once it takes the turn.
CREATE TABLE quiet_skips (
  channel_id TEXT NOT NULL,
  thread TEXT NOT NULL,               -- the inbox entry's key, as the agent is named
  at TEXT NOT NULL,                   -- when it last let messages pass
  PRIMARY KEY (channel_id, thread)
) WITHOUT ROWID;

-- The experiment's turns per day, arm, customer, team and kind (assigned, messages, idle,
-- wakeup, watch, related, sidebar), by whether the channel was quiet and the turn taken or let
-- pass; and what the model cost after the turns taken (pi's catalog prices), for COGS.
CREATE TABLE quiet_turns (
  day TEXT NOT NULL,
  arm TEXT NOT NULL,
  org TEXT NOT NULL DEFAULT '',
  team TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  quiet INTEGER NOT NULL,
  taken INTEGER NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, arm, org, team, kind, quiet, taken)
) WITHOUT ROWID;

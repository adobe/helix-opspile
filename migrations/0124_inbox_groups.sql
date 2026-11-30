-- Each team inbox entry's totals, kept as its threads change (src/api.js, teamPage): a team's
-- inbox grouped every thread of the team on each load, and an alert channel files tens of
-- thousands of threads under its team. An entry is a group of threads, its key
-- COALESCE(logical_thread, thread), per team. A thread counts unless it is ignored or a channel
-- thread of nothing but system notices (`hasPost` in src/api.js). `latest` is the newest
-- COALESCE(last_at, any_at) of those threads; `total` their messages.
CREATE TABLE inbox_groups (
  team TEXT NOT NULL,
  g TEXT NOT NULL,
  n INTEGER NOT NULL,
  total INTEGER NOT NULL,
  latest TEXT,
  PRIMARY KEY (team, g)
) WITHOUT ROWID;
CREATE INDEX inbox_groups_latest ON inbox_groups(team, latest DESC, g DESC);

INSERT INTO inbox_groups (team, g, n, total, latest)
  SELECT t.team, COALESCE(t.logical_thread, t.thread), COUNT(*), SUM(t.messages),
    MAX(COALESCE(t.last_at, t.any_at))
  FROM threads t
  WHERE t.kind != 'ignore' AND NOT (t.kind = 'channel' AND t.last_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM messages m WHERE m.thread = t.thread AND m.author_key IS NOT NULL
      AND m.deleted = 0))
  GROUP BY 1, 2;

-- A thread comes in: one more in its entry.
CREATE TRIGGER inbox_groups_insert AFTER INSERT ON threads
WHEN NEW.kind != 'ignore' AND NOT (NEW.kind = 'channel' AND NEW.last_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM messages m WHERE m.thread = NEW.thread AND m.author_key IS NOT NULL
    AND m.deleted = 0))
BEGIN
  INSERT INTO inbox_groups (team, g, n, total, latest)
    VALUES (NEW.team, COALESCE(NEW.logical_thread, NEW.thread), 1, NEW.messages,
      COALESCE(NEW.last_at, NEW.any_at))
    ON CONFLICT (team, g) DO UPDATE SET n = n + 1, total = total + excluded.total,
      latest = CASE WHEN excluded.latest IS NULL THEN latest
        WHEN latest IS NULL OR excluded.latest > latest THEN excluded.latest ELSE latest END;
END;

-- A thread goes: its entry counted again (rare).
CREATE TRIGGER inbox_groups_delete AFTER DELETE ON threads
BEGIN
  DELETE FROM inbox_groups WHERE team = OLD.team AND g = COALESCE(OLD.logical_thread, OLD.thread);
  INSERT INTO inbox_groups (team, g, n, total, latest)
    SELECT t.team, COALESCE(t.logical_thread, t.thread), COUNT(*), SUM(t.messages),
      MAX(COALESCE(t.last_at, t.any_at))
    FROM threads t
    WHERE t.team = OLD.team AND COALESCE(t.logical_thread, t.thread) = COALESCE(OLD.logical_thread, OLD.thread)
      AND t.kind != 'ignore' AND NOT (t.kind = 'channel' AND t.last_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.thread = t.thread AND m.author_key IS NOT NULL
          AND m.deleted = 0))
    GROUP BY 1, 2;
END;

-- A thread changes what its entry adds up: re-threaded, moved to another team, its kind, its
-- activity or its number of messages. First the new values go into the entry it is in now, then
-- the old ones leave the entry it was in (the same one, mostly). Whether the old values counted
-- is told by the thread's messages as they are now: the message triggers below count an entry
-- again whenever its threads' messages change that.
CREATE TRIGGER inbox_groups_update AFTER UPDATE OF team, logical_thread, kind, last_at, any_at,
  messages ON threads
WHEN OLD.team IS NOT NEW.team OR OLD.logical_thread IS NOT NEW.logical_thread
  OR OLD.kind IS NOT NEW.kind OR OLD.last_at IS NOT NEW.last_at OR OLD.any_at IS NOT NEW.any_at
  OR OLD.messages IS NOT NEW.messages
BEGIN
  INSERT INTO inbox_groups (team, g, n, total, latest)
    SELECT NEW.team, COALESCE(NEW.logical_thread, NEW.thread), 1, NEW.messages,
      COALESCE(NEW.last_at, NEW.any_at)
    WHERE NEW.kind != 'ignore' AND NOT (NEW.kind = 'channel' AND NEW.last_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread = NEW.thread
        AND m.author_key IS NOT NULL AND m.deleted = 0))
    ON CONFLICT (team, g) DO UPDATE SET n = n + 1, total = total + excluded.total,
      latest = CASE WHEN excluded.latest IS NULL THEN latest
        WHEN latest IS NULL OR excluded.latest > latest THEN excluded.latest ELSE latest END;
  UPDATE inbox_groups SET n = n - 1, total = total - OLD.messages
    WHERE team = OLD.team AND g = COALESCE(OLD.logical_thread, OLD.thread)
      AND OLD.kind != 'ignore' AND NOT (OLD.kind = 'channel' AND OLD.last_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread = OLD.thread
          AND m.author_key IS NOT NULL AND m.deleted = 0));
  DELETE FROM inbox_groups WHERE team = OLD.team AND g = COALESCE(OLD.logical_thread, OLD.thread)
    AND n <= 0;
  -- The old activity may have been the entry's newest: then its newest is looked up again,
  -- unless the thread stayed in the entry, still counts, and only got newer.
  UPDATE inbox_groups SET latest = (SELECT MAX(COALESCE(t.last_at, t.any_at)) FROM threads t
      WHERE t.team = OLD.team AND COALESCE(t.logical_thread, t.thread) = COALESCE(OLD.logical_thread, OLD.thread)
        AND t.kind != 'ignore' AND NOT (t.kind = 'channel' AND t.last_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM messages m WHERE m.thread = t.thread AND m.author_key IS NOT NULL
            AND m.deleted = 0)))
    WHERE team = OLD.team AND g = COALESCE(OLD.logical_thread, OLD.thread)
      AND latest IS COALESCE(OLD.last_at, OLD.any_at)
      AND NOT (OLD.team IS NEW.team AND OLD.logical_thread IS NEW.logical_thread
        AND NEW.kind != 'ignore' AND NOT (NEW.kind = 'channel' AND NEW.last_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread = NEW.thread
            AND m.author_key IS NOT NULL AND m.deleted = 0))
        AND COALESCE(COALESCE(NEW.last_at, NEW.any_at) >= COALESCE(OLD.last_at, OLD.any_at), 0));
END;

-- A message with an author comes, goes, or is deleted or restored in a channel thread that has
-- no person's message (`last_at` NULL): whether the thread counts may have changed, so its
-- entry is counted again. Any other thread counts either way.
CREATE TRIGGER inbox_groups_message_insert AFTER INSERT ON messages
WHEN NEW.author_key IS NOT NULL
BEGIN
  DELETE FROM inbox_groups WHERE (team, g) IN (SELECT x.team, COALESCE(x.logical_thread, x.thread)
    FROM threads x WHERE x.thread = NEW.thread AND x.kind = 'channel' AND x.last_at IS NULL);
  INSERT INTO inbox_groups (team, g, n, total, latest)
    SELECT t.team, COALESCE(t.logical_thread, t.thread), COUNT(*), SUM(t.messages),
      MAX(COALESCE(t.last_at, t.any_at))
    FROM threads x JOIN threads t ON t.team = x.team
      AND COALESCE(t.logical_thread, t.thread) = COALESCE(x.logical_thread, x.thread)
    WHERE x.thread = NEW.thread AND x.kind = 'channel' AND x.last_at IS NULL
      AND t.kind != 'ignore' AND NOT (t.kind = 'channel' AND t.last_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.thread = t.thread AND m.author_key IS NOT NULL
          AND m.deleted = 0))
    GROUP BY 1, 2;
END;

CREATE TRIGGER inbox_groups_message_update AFTER UPDATE OF thread, author_key, deleted ON messages
WHEN OLD.thread IS NOT NEW.thread OR OLD.author_key IS NOT NEW.author_key
  OR OLD.deleted IS NOT NEW.deleted
BEGIN
  DELETE FROM inbox_groups WHERE (team, g) IN (SELECT x.team, COALESCE(x.logical_thread, x.thread)
    FROM threads x WHERE x.thread IN (OLD.thread, NEW.thread) AND x.kind = 'channel'
      AND x.last_at IS NULL);
  INSERT INTO inbox_groups (team, g, n, total, latest)
    SELECT t.team, COALESCE(t.logical_thread, t.thread), COUNT(*), SUM(t.messages),
      MAX(COALESCE(t.last_at, t.any_at))
    FROM threads t
    WHERE (t.team, COALESCE(t.logical_thread, t.thread)) IN (
        SELECT x.team, COALESCE(x.logical_thread, x.thread) FROM threads x
        WHERE x.thread IN (OLD.thread, NEW.thread) AND x.kind = 'channel' AND x.last_at IS NULL)
      AND t.kind != 'ignore' AND NOT (t.kind = 'channel' AND t.last_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.thread = t.thread AND m.author_key IS NOT NULL
          AND m.deleted = 0))
    GROUP BY 1, 2;
END;

CREATE TRIGGER inbox_groups_message_delete AFTER DELETE ON messages
WHEN OLD.author_key IS NOT NULL
BEGIN
  DELETE FROM inbox_groups WHERE (team, g) IN (SELECT x.team, COALESCE(x.logical_thread, x.thread)
    FROM threads x WHERE x.thread = OLD.thread AND x.kind = 'channel' AND x.last_at IS NULL);
  INSERT INTO inbox_groups (team, g, n, total, latest)
    SELECT t.team, COALESCE(t.logical_thread, t.thread), COUNT(*), SUM(t.messages),
      MAX(COALESCE(t.last_at, t.any_at))
    FROM threads x JOIN threads t ON t.team = x.team
      AND COALESCE(t.logical_thread, t.thread) = COALESCE(x.logical_thread, x.thread)
    WHERE x.thread = OLD.thread AND x.kind = 'channel' AND x.last_at IS NULL
      AND t.kind != 'ignore' AND NOT (t.kind = 'channel' AND t.last_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.thread = t.thread AND m.author_key IS NOT NULL
          AND m.deleted = 0))
    GROUP BY 1, 2;
END;

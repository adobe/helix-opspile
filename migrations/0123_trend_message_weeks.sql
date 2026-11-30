-- Count messages, not logical entries: a rethread or a change of kind needs no backfill.
CREATE TABLE trend_message_weeks (
  week TEXT NOT NULL,
  thread TEXT NOT NULL,
  n INTEGER NOT NULL CHECK (n > 0),
  PRIMARY KEY (week, thread)
) WITHOUT ROWID;
INSERT INTO trend_message_weeks (week, thread, n)
  SELECT date(at, '-6 days', 'weekday 1'), thread, COUNT(*) FROM messages
  WHERE counted = 1 AND deleted = 0 AND date(at, '-6 days', 'weekday 1') IS NOT NULL GROUP BY 1, 2;

-- A message with an unparseable timestamp has no week; never reject the message itself.
CREATE TRIGGER trend_week_insert AFTER INSERT ON messages WHEN NEW.counted = 1 AND NEW.deleted = 0
  AND date(NEW.at, '-6 days', 'weekday 1') IS NOT NULL
BEGIN
  INSERT INTO trend_message_weeks (week, thread, n) VALUES (date(NEW.at, '-6 days', 'weekday 1'), NEW.thread, 1)
    ON CONFLICT (week, thread) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER trend_week_delete AFTER DELETE ON messages WHEN OLD.counted = 1 AND OLD.deleted = 0
BEGIN
  DELETE FROM trend_message_weeks WHERE thread = OLD.thread AND week = date(OLD.at, '-6 days', 'weekday 1') AND n = 1;
  UPDATE trend_message_weeks SET n = n - 1 WHERE thread = OLD.thread AND week = date(OLD.at, '-6 days', 'weekday 1');
END;
-- Update the old bucket before the row changes and the new one afterwards. A replay or
-- unrelated edit does not touch either bucket.
CREATE TRIGGER trend_week_move_out BEFORE UPDATE OF thread, at, counted, deleted ON messages
WHEN OLD.counted = 1 AND OLD.deleted = 0 AND (OLD.thread != NEW.thread OR OLD.at != NEW.at OR OLD.counted != NEW.counted OR OLD.deleted != NEW.deleted)
BEGIN
  DELETE FROM trend_message_weeks WHERE thread = OLD.thread AND week = date(OLD.at, '-6 days', 'weekday 1') AND n = 1;
  UPDATE trend_message_weeks SET n = n - 1 WHERE thread = OLD.thread AND week = date(OLD.at, '-6 days', 'weekday 1');
END;
CREATE TRIGGER trend_week_move_in AFTER UPDATE OF thread, at, counted, deleted ON messages
WHEN NEW.counted = 1 AND NEW.deleted = 0 AND date(NEW.at, '-6 days', 'weekday 1') IS NOT NULL
  AND (OLD.thread != NEW.thread OR OLD.at != NEW.at OR OLD.counted != NEW.counted OR OLD.deleted != NEW.deleted)
BEGIN
  INSERT INTO trend_message_weeks (week, thread, n) VALUES (date(NEW.at, '-6 days', 'weekday 1'), NEW.thread, 1)
    ON CONFLICT (week, thread) DO UPDATE SET n = n + 1;
END;

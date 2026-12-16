-- When a Rebuild's job took its build (src/topicrebuild.js runRebuild), in one statement before
-- it: a job delivered again (its invocation died) builds no second map, but goes on from the map
-- recorded (`map`: split it once it is reconciled) or ends the Rebuild with what stopped it.
ALTER TABLE topic_rebuilds ADD COLUMN started_at TEXT;
-- The Rebuilds whose job ran before: their builds were taken.
UPDATE topic_rebuilds SET started_at = asked_at WHERE map IS NOT NULL OR done_at IS NOT NULL;

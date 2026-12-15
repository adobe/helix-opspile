-- Hunch Engineering reads signals now (src/signals.js, the signals database, env.SIGNALS), not
-- the change feed: what started before a hunch is `signals` (episodes of the teams' and
-- customers' alert channels and feeds), read once the signals database answered
-- (`signals_at`). An alert hunch (`alerts` 1) was found from those episodes alone, before any
-- customer wrote in; its threads' `scope` is the team's or customer's whose signal it is
-- (`team:<slug>`, `org:<slug>`), and it counts scopes where another counts customers. The change
-- feed's columns go (src/changes.js is gone).
ALTER TABLE hunches ADD COLUMN alerts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hunches ADD COLUMN signals TEXT;
ALTER TABLE hunches ADD COLUMN signals_at TEXT;
ALTER TABLE hunches DROP COLUMN changes;
ALTER TABLE hunches DROP COLUMN changes_at;
ALTER TABLE hunch_threads ADD COLUMN scope TEXT;

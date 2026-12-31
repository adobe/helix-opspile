-- Indexes for three cron jobs that read every thread or every message each run, together enough to
-- overload the database. Each has only the rows its job wants, and none of an alert nobody answered,
-- so the alerts, most of the threads, cost no write here.
--
-- SQLite uses such an index for any query whose conditions say what the index's does. These say it
-- in a way of their own (`IS 'channel'`, not `= 'channel'`), as the job's query does, so that no
-- other query is planned anew: one that finds the messages of the last days by their time would
-- read every channel's threads by the first of these instead.

-- When each customer's channels were last active (src/dreams.js `dueDreams`): one search a customer.
CREATE INDEX IF NOT EXISTS threads_org_active
  ON threads(org, MAX(COALESCE(any_at, ''), COALESCE(last_at, ''))) WHERE kind IS 'channel';

-- The threads the vectors' sweep looks for (src/vectors.js `sweepVectors`, whose BEHIND this is):
-- those behind on their vectors or full-text items, and those re-filed as an alert or ignored that
-- still have a vector. A thread leaves the index once it is caught up.
CREATE INDEX IF NOT EXISTS threads_behind ON threads(any_at)
  WHERE (kind = 'channel' AND last_at IS NOT NULL AND imported = 0
      AND (vectorized_through IS NOT any_at OR indexed_through IS NOT any_at)
    OR kind != 'channel' AND embedded IS NOT NULL);

-- Who outside Adobe posted in which thread, and whose each thread is that a person posted in
-- (src/partners.js DOMAIN_ROWS), so that neither the messages nor the threads are read for it.
CREATE INDEX IF NOT EXISTS messages_outside ON messages(author_key, thread)
  WHERE staff IS 0 AND deleted IS 0 AND counted IS 1;
CREATE INDEX IF NOT EXISTS threads_said ON threads(thread, org) WHERE last_at > '';

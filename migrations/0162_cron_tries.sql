-- When the cron last tried a job too heavy to try every run (src/crontries.js claimTry): the
-- weekly topic map (`topicmap`, src/topicmap.js sweepTopicMap) first. Claimed in one statement,
-- before the job, only while the last try is the job's back-off old, so a try that fails (D1
-- overloaded) waits as one that came to something does, and two runs at once try once. A try
-- is no outcome: what the job made says that (for the topic map, `topic_maps`).
CREATE TABLE cron_tries (
  job TEXT PRIMARY KEY,
  tried_at TEXT NOT NULL
);
-- The cron's last map was its last try.
INSERT INTO cron_tries (job, tried_at)
  SELECT 'topicmap', MAX(built_at) FROM topic_maps WHERE built_by = 'cron'
  HAVING MAX(built_at) IS NOT NULL;

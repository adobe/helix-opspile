-- Indexes for what to follow, suggested (src/followsuggest.js), which is asked as the inbox opens:
-- every customer's conversations of the last weeks, those of the channels someone posts in, and who
-- wrote in the threads of the customers it shows. Each has all its query reads, so no thread or
-- message is looked up (from a cold cache, a page each), and no alert, most of the threads.
--
-- What they cost: a message of a person in a conversation writes one more row in each of the first
-- three (`last_at` moves with it), one of a person outside Adobe in the last too: 3 or 4 on top of
-- some 25. An alert nobody answers writes none.
--
-- SQLite uses them only where a query says its conditions as they do (`IS`, not `=`), so no other
-- query is planned anew (see 20261230165255_scan_indexes.sql).

-- By when they were last active: what is talked about (`trendAt`), and by whom (`customersIn`).
CREATE INDEX IF NOT EXISTS threads_talk
  ON threads(last_at, thread, logical_thread, org, source, channel_id) WHERE kind IS 'channel';

-- By channel (`channelsBy`).
CREATE INDEX IF NOT EXISTS threads_channel_talk
  ON threads(channel_id, source, last_at, root_at, logical_thread, thread, org)
  WHERE kind IS 'channel';

-- By customer, the threads a person wrote in; and by thread, who outside Adobe did
-- (src/orgmerge.js `mailDomains` of a list).
CREATE INDEX IF NOT EXISTS threads_org_said ON threads(org, thread) WHERE last_at > '';
CREATE INDEX IF NOT EXISTS messages_thread_outside ON messages(thread, author_key)
  WHERE staff IS 0 AND deleted IS 0 AND counted IS 1;

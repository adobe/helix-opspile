-- A channel's threads active since a time, by one search of this index (src/signals.js
-- `pollChannel`, every POLL_MS for each declared channel): threads_skeleton had the channel's
-- threads but not their time, so finding the few active since the cursor read every one of them,
-- the hundred thousand of an alert channel's, enough to overload the database.
CREATE INDEX IF NOT EXISTS threads_channel_any ON threads(source, tenant, channel_id, any_at);

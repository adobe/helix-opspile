-- The incident number or monitor of a bot's root, before re-threading drops numbers and links.
-- Index at ingestion: the firing is a candidate even if its re-thread job has not run yet.
ALTER TABLE messages ADD COLUMN alert_key TEXT;
CREATE INDEX messages_alert_key ON messages(source, tenant, channel_id, alert_key, at)
  WHERE alert_key IS NOT NULL;

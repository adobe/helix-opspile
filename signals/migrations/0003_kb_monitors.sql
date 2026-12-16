-- Only explicit monitor declarations create managed subscriptions. A manual source keeps NULL
-- paths and its owner, ID and history. enabled remains the manager's choice even when retired.
ALTER TABLE sources ADD COLUMN kb_paths TEXT;
ALTER TABLE sources ADD COLUMN kb_missing_since TEXT;
ALTER TABLE sources ADD COLUMN kb_retired INTEGER NOT NULL DEFAULT 0;
CREATE INDEX sources_feed ON sources(url, kind) WHERE url IS NOT NULL;

-- One reconciler even if a cron delivery is repeated. Never exposed through query_signals.
CREATE TABLE monitor_run (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  holder TEXT,
  until_at TEXT,
  position INTEGER NOT NULL DEFAULT 0
);
INSERT INTO monitor_run (singleton) VALUES (1);

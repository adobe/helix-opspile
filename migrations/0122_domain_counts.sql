-- Grouped inputs for partner and customer domains, computed by the cron. No addresses.
CREATE TABLE domain_counts (
  org TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT,
  domain TEXT NOT NULL,
  people INTEGER NOT NULL,
  threads INTEGER NOT NULL,
  PRIMARY KEY (org, domain)
) WITHOUT ROWID;
-- Distinguish an empty result from a snapshot that has never been built.
CREATE TABLE domain_counts_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at INTEGER NOT NULL
);

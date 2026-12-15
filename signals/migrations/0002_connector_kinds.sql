-- Feed kinds are registered in src/signalkinds.js, not enumerated in a second place in SQL.
-- Replace only the constrained column. Dropping and recreating sources would delete its items
-- (ON DELETE CASCADE). All inserts name the kind; an omitted one must not become a channel.
ALTER TABLE sources ADD COLUMN connector TEXT NOT NULL DEFAULT 'unknown'
  CHECK (length(connector) BETWEEN 1 AND 64 AND connector NOT GLOB '*[^a-z0-9_-]*');
UPDATE sources SET connector = kind;
ALTER TABLE sources DROP COLUMN kind;
ALTER TABLE sources RENAME COLUMN connector TO kind;

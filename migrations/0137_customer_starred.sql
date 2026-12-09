-- A customer a person put among their regulars by its star (src/standing.js, STATE-MACHINES.md,
-- "Customer marks"): `starred_at`, when they did. While it is set the customer is one of their
-- regulars whatever their posting hours say; unstarring it clears it (and, of one that is a
-- regular by its hours too, sets `unstarred_at`).
ALTER TABLE customer_marks ADD COLUMN starred_at TEXT;

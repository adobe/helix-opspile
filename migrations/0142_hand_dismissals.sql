-- "Needs a hand" (src/hand.js, docs/ARCHITECTURE.md): the entries a person dismissed from their
-- list of conversations they could help with. `thread` is the inbox entry's key
-- (`COALESCE(logical_thread, thread)`) as it was when they dismissed it; the list matches it
-- against the entry's key and its members' at read time, so a dismissed entry stays dismissed
-- when another thread is folded into it, and a member split out of it that was not the dismissed
-- key comes back. Per person; nobody reads another's.
CREATE TABLE hand_dismissals (
  person INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  thread TEXT NOT NULL,
  dismissed_at TEXT NOT NULL,
  PRIMARY KEY (person, thread)
);

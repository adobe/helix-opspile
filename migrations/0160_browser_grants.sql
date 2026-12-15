-- Browser grants (src/browserrequests.js): the audit trail of what each browser request's lease
-- was granted, who granted it, and when. A row for each change of a request's grant: native's
-- approval in the operator's terminal, each change a scope record brings since (the operator
-- widened, narrowed, extended or shortened it in the console, or granted the agent's
-- `slicc lease expand`), and its end. Each is written in the same batch as the change of
-- `browser_requests` it records, on the same condition (the state that write starts from), so
-- the two never disagree. Rows are never updated or deleted: the triggers below refuse it.
--
-- change: approved | widened | narrowed | changed (more of one and less of another) | extended
--   | shortened | expanded (widened by what the agent asked for with `slicc lease expand`)
--   | ended.
-- operator: whose terminal granted it (`browser_requests.operator`).
-- sites, can: JSON, what the lease holds after the change (`{ kind, url }` each; the scopes, read
--   first); an end's, what it held when it ended.
-- expires_at: until when; an end's, when it ended.
-- reason: an end's: native's (E_REVOKED, E_EXPIRED…), E_WIDENED or E_STOPPED (the agent's own
--   `slicc lease stop`).
-- ended_by: who ended it in the inbox (End now): its operator, or one of the admin team.
CREATE TABLE browser_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request TEXT NOT NULL,
  thread TEXT NOT NULL,
  operator INTEGER,
  change TEXT NOT NULL,
  sites TEXT,
  can TEXT,
  expires_at TEXT,
  reason TEXT,
  ended_by INTEGER,
  at TEXT NOT NULL
);
CREATE INDEX browser_grants_request ON browser_grants (request, id);
CREATE INDEX browser_grants_thread ON browser_grants (thread, at);
CREATE INDEX browser_grants_at ON browser_grants (at);
CREATE TRIGGER browser_grants_no_update BEFORE UPDATE ON browser_grants
BEGIN
  SELECT RAISE(ABORT, 'browser_grants is append-only');
END;
CREATE TRIGGER browser_grants_no_delete BEFORE DELETE ON browser_grants
BEGIN
  SELECT RAISE(ABORT, 'browser_grants is append-only');
END;

-- Who ended a running lease in the inbox (End now), as its `browser_grants` row says.
ALTER TABLE browser_requests ADD COLUMN ended_by INTEGER;

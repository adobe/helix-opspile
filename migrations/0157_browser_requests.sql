-- Browser requests (src/browserrequests.js): while it answers a sidebar message, a thread agent
-- asks to read a page in the browser of whoever works the thread (request_browser). Anyone who
-- may work the thread connects their native slicc terminal from the request's card, or denies
-- it; native slicc approves each lease. A lease the agent starts must fit an open request.
--
--   pending -> (connected) -> (approved) -> done
--   pending -> denied | refused
--
-- A pending request that was never approved is `expired` past its deadline, and an approved one
-- is `done` past `expires_at`: both read off the clock.
CREATE TABLE browser_requests (
  id TEXT PRIMARY KEY,
  thread TEXT NOT NULL,
  sidebar TEXT,
  -- An https origin or exact URL, as slicc lease start takes it, and which of the two it is.
  allow TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  ttl_seconds INTEGER NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deadline TEXT NOT NULL,
  -- Who connected their terminal for it, and when the agent was told (once).
  operator INTEGER,
  connected_at TEXT,
  -- The native grant: approved in the operator's terminal, until expires_at.
  approved_at TEXT,
  expires_at TEXT,
  ended_at TEXT,
  -- Why it ended: a lease's reason (E_REVOKED…), 'terminal' for a native denial, 'scope'.
  outcome TEXT,
  decided_by INTEGER
);
CREATE INDEX browser_requests_thread ON browser_requests (thread, status);

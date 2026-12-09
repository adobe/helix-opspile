-- The messages a thread agent was not shown, as Clef took them for a possible prompt injection
-- (src/agent/deliver.js `screen`), copied from its Durable Object's verdicts (`verdict:<id>`,
-- src/agent/withheld.js `keepWithheld`) so that the inbox shows them withheld without starting
-- the agent. A check that could not run is no verdict and has no row. `released_*` is who let
-- the agent read it, and when (POST /api/agent/release, src/agent/stub.js `releaseMessage`):
-- the agent's verdict says so too, and it reads the message from then on.
CREATE TABLE agent_withheld (
  thread TEXT NOT NULL,               -- the message's thread (a member of the inbox entry)
  message TEXT NOT NULL,              -- its id
  p REAL NOT NULL,                    -- Clef's probability that it is one
  at TEXT NOT NULL,                   -- when the agent kept it here
  released_by INTEGER,                -- people.id
  released_by_name TEXT,
  released_at TEXT,
  PRIMARY KEY (thread, message)
);

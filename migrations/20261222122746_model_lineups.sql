-- The agents' models (src/lineups.js; docs/ARCHITECTURE.md, "The models' lineup"): the base model
-- and the models new threads are split between, by version. A change adds a version, in effect from
-- its `at` until the next one's; none is ever changed. Without one, AGENT_MODEL alone.
CREATE TABLE model_lineups (
  version INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  base TEXT NOT NULL,                 -- a Bedrock inference profile, one of `models`
  models TEXT NOT NULL,               -- JSON: [{ arm, model, prices? }], the base first
  why TEXT,
  by TEXT                             -- who saved it (mail address)
);

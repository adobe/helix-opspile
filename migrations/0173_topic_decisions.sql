-- Decisions the cron prepares for the Topics page (src/topicdecisions.js, src/agent/topicdecision.js;
-- docs/STATE-MACHINES.md, "Topic decisions"; docs/models/TopicDecision.tla): each proposal a person
-- decides on (the catalog's, kind `product` or `feature` of `topic_candidates`, and the balance
-- engine's) is handed to the agent of the knowledge base it is about, which reads and answers with
-- a change it suggests, kept here for a person to apply or dismiss. Nothing here is applied by
-- itself.

-- One row per time the agent is asked about a proposal, written before it is asked. `kind` the
-- proposal's kind, `proposal` its key on the page then (`feature:<map>:<cluster>`), `subject` what
-- it is about, the same from map to map (`tech:<id>`, an area's path), `basis` what the agent read
-- of it that a person may change (the catalog's entry and its features), `threads` its thread keys
-- (JSON; never titles), what the next map's proposal is compared with: the same kind, subject and
-- basis, and its threads at MATCH (Jaccard), is the same proposal, and this row is its. `input` is
-- what the agent was told (JSON: names, ids and counts). `team` whose agent (`kb:<team>:`).
-- `outcome`: done (its summary and change are in), unanswered (the session settled without one),
-- timeout; a failure is never a change, and the proposal is asked again RETRY_MS later.
-- `summary` (1-3 plain sentences, no customer's name) and `change` (JSON, `{ kind, … }`) are the
-- agent's, in one statement with `ended_at`. `decision` (applied, dismissed) is a person's, under
-- the claim `deciding`, with `decided_by`, `decided_at` and the commit an apply made.
CREATE TABLE topic_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  proposal TEXT NOT NULL,
  subject TEXT NOT NULL,
  basis TEXT NOT NULL DEFAULT '',
  threads TEXT NOT NULL DEFAULT '[]',
  input TEXT NOT NULL,
  team TEXT NOT NULL,
  started_at TEXT NOT NULL,
  submitted_at TEXT,
  error TEXT,
  ended_at TEXT,
  outcome TEXT,
  summary TEXT,
  change TEXT,
  deciding TEXT,
  decision TEXT,
  decided_by TEXT,
  decided_at TEXT,
  decided_commit TEXT
);
-- One open row per subject of a kind: two cron runs at once ask the agent once.
CREATE UNIQUE INDEX topic_decisions_open ON topic_decisions (kind, subject) WHERE ended_at IS NULL;
CREATE INDEX topic_decisions_subject ON topic_decisions (kind, subject, id);

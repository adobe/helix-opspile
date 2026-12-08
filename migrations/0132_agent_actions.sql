-- What the thread and knowledge-base agents did that a person would count, one row per action
-- that took effect (src/agentactions.js): a commit to a knowledge base (kb_write, draw_stack), a
-- thread resolved or taken back (resolve_thread), labeled (label_thread), and a follow-up: a
-- question to a colleague (ask_teammate), a word to whoever asked in the sidebar
-- (sidebar_followup), a wake-up set (wakeup_after, wakeup_after_idle), a membership request
-- (request_membership). By the agent's name, so that the COGS dashboard counts them by an
-- experiment's arm, as it counts the drafts (src/cogs/report.js `experimentActions`). What the
-- action changed stays where it is (the commit, agent_labels, questions, …); a row that could not
-- be written is not tried again, and nothing reads one to decide.
CREATE TABLE agent_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,                -- the agent's name: an inbox entry's key, or kb:<team>:<org>
  action TEXT NOT NULL,               -- kb_write | draw_stack | resolve | unresolve | label |
                                      -- ask_teammate | sidebar_followup | wakeup_after |
                                      -- wakeup_after_idle | request_membership
  repo TEXT,                          -- a commit's knowledge base (its Artifacts repo)
  sha TEXT,                           -- the commit
  files INTEGER,                      -- the files it wrote or deleted (not index.md and log.md)
  org TEXT NOT NULL DEFAULT '',
  team TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX agent_actions_at ON agent_actions(at);

-- An experiment's arms as they stand (src/experimentstates.js), for those that keep it (`states`
-- in src/experiments.js): of each arm's threads with a message in the window so far, in a channel
-- with an agent, how many are not resolved and how many of those wait on the team, by customer and team,
-- counted by the cron once an hour while the window is open. A day's row is counted again over
-- the day, so its last count is how the day ended; the window's last day's, how the window did.
CREATE TABLE experiment_states (
  experiment TEXT NOT NULL,
  arm TEXT NOT NULL,
  day TEXT NOT NULL,                  -- YYYY-MM-DD, UTC
  org TEXT NOT NULL DEFAULT '',
  team TEXT NOT NULL DEFAULT '',
  threads INTEGER NOT NULL,
  open INTEGER NOT NULL,              -- not resolved: no staff ✅ or agent's resolution, nor Clef's
  waiting INTEGER NOT NULL,           -- of those, waiting on us (src/threads.js waitingOn)
  at TEXT NOT NULL,                   -- when it was counted
  PRIMARY KEY (experiment, arm, day, org, team)
);

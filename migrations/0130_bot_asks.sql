-- Bots the thread agents may message (`ask_bot`, src/agent/askbot.js): the admin team says so in
-- the bot's review (src/ourbots.js), for an Adobe Slack bot only, with the Slack channel the
-- agents talk to it in, where the opspile app and the bot both are (Slack lets no bot write to
-- another one directly), and what it knows, which the agents are told. `askable` 1 may, 0 or NULL
-- not; the channel and the note stay when it is taken back. Looking the account up again
-- (src/lookup.js, getIdentity) leaves them as they are.
ALTER TABLE identities ADD COLUMN askable INTEGER;
ALTER TABLE identities ADD COLUMN ask_channel TEXT;   -- Slack channel id, in the bot's tenant
ALTER TABLE identities ADD COLUMN ask_about TEXT;     -- what it knows, and when to ask it
ALTER TABLE identities ADD COLUMN ask_by TEXT;        -- who said it may be messaged, or not
ALTER TABLE identities ADD COLUMN ask_at TEXT;

-- The conversations the agents started with those bots: one row per Slack thread, written once
-- its first question is posted, the asking agent's (`agent`, its thread's key), so that it
-- follows up in and reads its own only.
CREATE TABLE bot_asks (
  agent TEXT NOT NULL,                -- the asking agent's thread key
  root TEXT NOT NULL,                 -- the Slack thread: its first question's ts
  bot TEXT NOT NULL,                  -- the bot's identity key
  channel TEXT NOT NULL,              -- the Slack channel it was asked in
  team TEXT,                          -- the asking agent's team
  asked_at TEXT NOT NULL,
  last_at TEXT NOT NULL,              -- its latest question
  asks INTEGER NOT NULL DEFAULT 1,    -- questions posted in it
  PRIMARY KEY (agent, root)
);
CREATE INDEX bot_asks_bot ON bot_asks(bot, last_at);

-- The thread agents' ask_bots tool (src/agent/agenttools.js) is on by default: on for every ops
-- team there is, as it is for every new one (`newTeams`). It does nothing until the admin team
-- says a bot may be messaged; a team's managers turn it off, for the team or one channel.
INSERT OR IGNORE INTO agent_tool_switches (tool, scope, target, enabled, changed_by, changed_at)
  SELECT 'ask_bots', 'team', slug, 1, 'migration 0130', '2026-12-07T00:00:00Z' FROM teams;

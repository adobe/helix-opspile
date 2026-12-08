-- Teams messages that started with an admin-bot command but did not mention the bot, so Teams
-- never delivered them to it, and opspile filed them through teams-admin-agent instead
-- (src/adminreplay.js). One row per message, written before it is filed (`claimed`), so that a
-- redelivery, a replay or an edit of it files nothing again; then what came of it: `filed`,
-- `refused` (admin-bot said why, in `detail`) or `unknown` (the call failed: it may have been
-- filed, and is not asked again).
CREATE TABLE admin_replays (
  source TEXT NOT NULL,               -- 'teams'
  tenant TEXT NOT NULL,
  message_id TEXT NOT NULL,           -- the Teams message id
  thread TEXT NOT NULL,               -- its platform thread's key
  action TEXT NOT NULL,               -- 'add' or 'remove'
  emails TEXT NOT NULL,               -- JSON array of the addresses
  requester TEXT,                     -- the author's identity key
  status TEXT NOT NULL,               -- 'claimed', 'filed', 'refused', 'unknown'
  detail TEXT,                        -- JSON: what admin-bot answered, or the error
  claimed_at TEXT NOT NULL,
  done_at TEXT,
  PRIMARY KEY (source, tenant, message_id)
);

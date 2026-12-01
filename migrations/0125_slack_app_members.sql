-- Whether a Slack app is a member of a channel, as Slack said when last asked (src/slackowner.js):
-- a channel shared between two Slack orgs (Slack Connect) reaches the inbox through both orgs'
-- apps, and is the older org's (src/slackapps.js), so a younger app's events of a channel an
-- older app is in are not filed. Asked again once `checked_at` is a day old. `app` is the app's
-- key (`slack`, `slack:<name>`).
CREATE TABLE slack_app_members (
  app TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  member INTEGER NOT NULL,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (app, channel_id)
) WITHOUT ROWID;

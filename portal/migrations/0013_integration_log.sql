-- The Portal page (docs/PORTAL-INTEGRATION.md, "The Portal page"): the admin team's settings of
-- the integration's hosts, channels and members in the inbox, and the record of every change of
-- them.
--
-- A host's own settings: the audience a new organization's channel gets when nobody says
-- otherwise (an approval, the host's own auto-approval), and whether it is suspended (no call of
-- it is admitted, as with no scopes, and its scopes stay as they were). `settings_by`, `_at`: who
-- changed one of them in the inbox, last.
ALTER TABLE integration_hosts ADD COLUMN default_audience TEXT NOT NULL DEFAULT 'shared'
  CHECK (default_audience IN ('shared', 'individual'));
ALTER TABLE integration_hosts ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0
  CHECK (suspended IN (0, 1));
ALTER TABLE integration_hosts ADD COLUMN settings_by TEXT;
ALTER TABLE integration_hosts ADD COLUMN settings_at INTEGER;
-- Who suspended or resumed a channel in the inbox, and when (an approval enables it the first
-- time: `approved_by`).
ALTER TABLE integration_customers ADD COLUMN state_by TEXT;
ALTER TABLE integration_customers ADD COLUMN state_at INTEGER;
-- Who revoked or restored a member in the inbox, and when.
ALTER TABLE integration_members ADD COLUMN active_by TEXT;
ALTER TABLE integration_members ADD COLUMN active_at INTEGER;

-- The record: one row per change, written by the triggers below in the change's own transaction,
-- so it says what happened whoever made it (the inbox, the portal's auto-approval, an operator's
-- SQL). `by` is the inbox's mail address of who did it, null for an operator or the portal
-- itself; `what` is `host.*`, `channel.*`, `member.*` or `request.*`; `value` what it is now,
-- `was` what it was; `who` whom it is about (a member's or a requester's name); `ref` their actor
-- or request ID; `detail` how (a member's match, a decline's reason). `at` is the change's own
-- time where its row stamps one (`auto_at`, `set_at`, …), else the transaction's. Kept 400 days.
CREATE TABLE integration_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL DEFAULT (unixepoch()),
  host TEXT NOT NULL,
  channel TEXT,
  what TEXT NOT NULL,
  value TEXT,
  was TEXT,
  who TEXT,
  ref TEXT,
  detail TEXT,
  by TEXT
);
CREATE INDEX integration_log_at ON integration_log(at, seq);
CREATE INDEX integration_log_host ON integration_log(host, seq);
CREATE INDEX integration_log_channel ON integration_log(channel, seq) WHERE channel IS NOT NULL;

-- Who the inbox acts for in a batch whose change has no column of its own that says it (a catch
-- taken off a channel): the batch sets it first and clears it last, in its one transaction.
CREATE TABLE integration_log_by (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  by TEXT
);
INSERT INTO integration_log_by (id, by) VALUES (1, NULL);

-- ---- What was recorded before, from the columns that say it -----------------------------------
INSERT INTO integration_log (at, host, what, value, by)
  SELECT auto_at, id, 'host.auto', CASE auto_approve WHEN 1 THEN 'on' ELSE 'off' END, auto_by
  FROM integration_hosts WHERE auto_at IS NOT NULL;
INSERT INTO integration_log (at, host, channel, what, value, who, detail, by)
  SELECT approved_at, host, channel, 'channel.reserved', name, org_name, tenant, approved_by
  FROM integration_customers WHERE approved_at IS NOT NULL;
INSERT INTO integration_log (at, host, channel, what, value, by)
  SELECT enabled_at, host, channel, 'channel.enabled', 'on', approved_by
  FROM integration_customers WHERE enabled_at IS NOT NULL;
INSERT INTO integration_log (at, host, channel, what, value, by)
  SELECT auto_at, host, channel, 'channel.auto', CASE auto_approve WHEN 1 THEN 'on' ELSE 'off' END,
    auto_by FROM integration_customers WHERE auto_at IS NOT NULL;
INSERT INTO integration_log (at, host, channel, what, value, by)
  SELECT audience_name_at, host, channel, 'channel.shown', audience_name, audience_name_by
  FROM integration_customers WHERE audience_name_at IS NOT NULL;
INSERT INTO integration_log (at, host, channel, what, value, by)
  SELECT a.set_at, c.host, c.channel, 'channel.audience', a.audience, a.set_by
  FROM channel_audiences a JOIN integration_customers c ON c.channel = a.channel;
INSERT INTO integration_log (at, host, channel, what, value, by)
  SELECT added_at, host, channel, 'channel.catch', kind || ':' || value, added_by
  FROM integration_catches;
INSERT INTO integration_log (at, host, channel, what, value, who, ref, detail, by)
  SELECT m.approved_at, c.host, m.channel, 'member.added',
    CASE m.auto WHEN 1 THEN 'auto' ELSE 'approved' END, a.name, m.actor, m.via, m.approved_by
  FROM integration_members m JOIN integration_customers c ON c.channel = m.channel
  JOIN integration_actors a ON a.channel = m.channel AND a.actor = m.actor
  WHERE m.approved_at IS NOT NULL;
INSERT INTO integration_log (at, host, what, who, ref, detail)
  SELECT requested_at, host, 'request.asked', name, id, org_name FROM integration_requests;
INSERT INTO integration_log (at, host, channel, what, value, who, ref, detail, by)
  SELECT decided_at, host, channel, 'request.' || status,
    CASE WHEN decided_name = 'auto-approved' THEN 'auto' END, name, id,
    CASE WHEN status = 'declined' THEN reason END, decided_by
  FROM integration_requests WHERE status != 'pending' AND decided_at IS NOT NULL;

-- ---- Hosts ------------------------------------------------------------------------------------
CREATE TRIGGER integration_log_host_added AFTER INSERT ON integration_hosts BEGIN
  INSERT INTO integration_log (host, what, value, detail, by) VALUES (NEW.id, 'host.added',
    NEW.product, CASE WHEN NEW.identity IS NULL THEN 'assertion' ELSE 'user-token' END,
    (SELECT by FROM integration_log_by WHERE id = 1));
END;
CREATE TRIGGER integration_log_host_auto AFTER UPDATE OF auto_approve ON integration_hosts
WHEN NEW.auto_approve IS NOT OLD.auto_approve BEGIN
  INSERT INTO integration_log (at, host, what, value, was, by) VALUES (COALESCE(CASE WHEN NEW.auto_at IS NOT OLD.auto_at THEN NEW.auto_at END, unixepoch()), NEW.id, 'host.auto',
    CASE NEW.auto_approve WHEN 1 THEN 'on' ELSE 'off' END,
    CASE OLD.auto_approve WHEN 1 THEN 'on' ELSE 'off' END,
    COALESCE((SELECT by FROM integration_log_by WHERE id = 1),
      CASE WHEN NEW.auto_at IS NOT OLD.auto_at THEN NEW.auto_by END));
END;
CREATE TRIGGER integration_log_host_product AFTER UPDATE OF product ON integration_hosts
WHEN NEW.product IS NOT OLD.product BEGIN
  INSERT INTO integration_log (at, host, what, value, was, by) VALUES (COALESCE(CASE WHEN NEW.settings_at IS NOT OLD.settings_at THEN NEW.settings_at END, unixepoch()), NEW.id, 'host.product',
    NEW.product, OLD.product, COALESCE((SELECT by FROM integration_log_by WHERE id = 1),
      CASE WHEN NEW.settings_at IS NOT OLD.settings_at THEN NEW.settings_by END));
END;
CREATE TRIGGER integration_log_host_audience AFTER UPDATE OF default_audience ON integration_hosts
WHEN NEW.default_audience IS NOT OLD.default_audience BEGIN
  INSERT INTO integration_log (at, host, what, value, was, by) VALUES (COALESCE(CASE WHEN NEW.settings_at IS NOT OLD.settings_at THEN NEW.settings_at END, unixepoch()), NEW.id, 'host.audience',
    NEW.default_audience, OLD.default_audience,
    COALESCE((SELECT by FROM integration_log_by WHERE id = 1),
      CASE WHEN NEW.settings_at IS NOT OLD.settings_at THEN NEW.settings_by END));
END;
CREATE TRIGGER integration_log_host_suspended AFTER UPDATE OF suspended ON integration_hosts
WHEN NEW.suspended IS NOT OLD.suspended BEGIN
  INSERT INTO integration_log (at, host, what, value, was, by) VALUES (COALESCE(CASE WHEN NEW.settings_at IS NOT OLD.settings_at THEN NEW.settings_at END, unixepoch()), NEW.id, 'host.suspended',
    CASE NEW.suspended WHEN 1 THEN 'on' ELSE 'off' END,
    CASE OLD.suspended WHEN 1 THEN 'on' ELSE 'off' END,
    COALESCE((SELECT by FROM integration_log_by WHERE id = 1),
      CASE WHEN NEW.settings_at IS NOT OLD.settings_at THEN NEW.settings_by END));
END;
CREATE TRIGGER integration_log_host_scopes AFTER UPDATE OF scopes ON integration_hosts
WHEN NEW.scopes IS NOT OLD.scopes BEGIN
  INSERT INTO integration_log (host, what, value, was, by) VALUES (NEW.id, 'host.scopes',
    NEW.scopes, OLD.scopes, (SELECT by FROM integration_log_by WHERE id = 1));
END;
-- Only the keys' IDs: the record holds no key material, public as it is.
CREATE TRIGGER integration_log_host_keys AFTER UPDATE OF jwks ON integration_hosts
WHEN NEW.jwks IS NOT OLD.jwks BEGIN
  INSERT INTO integration_log (host, what, value, was, by) VALUES (NEW.id, 'host.keys',
    (SELECT group_concat(json_extract(value, '$.kid'), ', ') FROM json_each(NEW.jwks, '$.keys')),
    (SELECT group_concat(json_extract(value, '$.kid'), ', ') FROM json_each(OLD.jwks, '$.keys')),
    (SELECT by FROM integration_log_by WHERE id = 1));
END;

-- ---- Channels ---------------------------------------------------------------------------------
CREATE TRIGGER integration_log_channel_added AFTER INSERT ON integration_customers BEGIN
  INSERT INTO integration_log (at, host, channel, what, value, who, detail, by) VALUES (COALESCE(NEW.approved_at, unixepoch()), NEW.host,
    NEW.channel, 'channel.reserved', NEW.name, NEW.org_name, NEW.tenant,
    COALESCE((SELECT by FROM integration_log_by WHERE id = 1), NEW.approved_by));
  INSERT INTO integration_log (host, channel, what, value, by) SELECT NEW.host, NEW.channel,
    'channel.enabled', 'on', (SELECT by FROM integration_log_by WHERE id = 1) WHERE NEW.enabled = 1;
END;
-- The first enabling is the approval's; a later one, or a suspension, whoever set `state_by`.
CREATE TRIGGER integration_log_channel_enabled AFTER UPDATE OF enabled ON integration_customers
WHEN NEW.enabled IS NOT OLD.enabled BEGIN
  INSERT INTO integration_log (at, host, channel, what, value, was, by) VALUES (COALESCE(CASE WHEN NEW.state_at IS NOT OLD.state_at THEN NEW.state_at END, unixepoch()), NEW.host, NEW.channel,
    'channel.enabled', CASE NEW.enabled WHEN 1 THEN 'on' ELSE 'off' END,
    CASE OLD.enabled WHEN 1 THEN 'on' ELSE 'off' END,
    COALESCE((SELECT by FROM integration_log_by WHERE id = 1),
      CASE WHEN NEW.state_at IS NOT OLD.state_at THEN NEW.state_by
        WHEN NEW.enabled = 1 AND OLD.enabled_at IS NULL THEN NEW.approved_by END));
END;
CREATE TRIGGER integration_log_channel_auto AFTER UPDATE OF auto_approve ON integration_customers
WHEN NEW.auto_approve IS NOT OLD.auto_approve BEGIN
  INSERT INTO integration_log (at, host, channel, what, value, was, by) VALUES (COALESCE(CASE WHEN NEW.auto_at IS NOT OLD.auto_at THEN NEW.auto_at END, unixepoch()), NEW.host, NEW.channel,
    'channel.auto', CASE NEW.auto_approve WHEN 1 THEN 'on' ELSE 'off' END,
    CASE OLD.auto_approve WHEN 1 THEN 'on' ELSE 'off' END,
    COALESCE((SELECT by FROM integration_log_by WHERE id = 1),
      CASE WHEN NEW.auto_at IS NOT OLD.auto_at THEN NEW.auto_by END));
END;
CREATE TRIGGER integration_log_channel_shown AFTER UPDATE OF audience_name ON integration_customers
WHEN NEW.audience_name IS NOT OLD.audience_name BEGIN
  INSERT INTO integration_log (at, host, channel, what, value, was, by) VALUES (COALESCE(CASE WHEN NEW.audience_name_at IS NOT OLD.audience_name_at THEN NEW.audience_name_at END, unixepoch()), NEW.host, NEW.channel,
    'channel.shown', NEW.audience_name, OLD.audience_name,
    COALESCE((SELECT by FROM integration_log_by WHERE id = 1),
      CASE WHEN NEW.audience_name_at IS NOT OLD.audience_name_at THEN NEW.audience_name_by END));
END;
-- An integration channel's audience; a lobby's channel is the standalone portal's, not here.
CREATE TRIGGER integration_log_audience_set AFTER INSERT ON channel_audiences
WHEN EXISTS (SELECT 1 FROM integration_customers WHERE channel = NEW.channel) BEGIN
  INSERT INTO integration_log (at, host, channel, what, value, was, by) VALUES (COALESCE(NEW.set_at, unixepoch()),
    (SELECT host FROM integration_customers WHERE channel = NEW.channel), NEW.channel,
    'channel.audience', NEW.audience,
    -- A channel never enabled had no audience before: it is made so.
    CASE WHEN (SELECT enabled_at FROM integration_customers WHERE channel = NEW.channel) IS NOT NULL
      THEN 'shared' END,
    COALESCE((SELECT by FROM integration_log_by WHERE id = 1), NEW.set_by));
END;
CREATE TRIGGER integration_log_audience AFTER UPDATE OF audience ON channel_audiences
WHEN NEW.audience IS NOT OLD.audience
  AND EXISTS (SELECT 1 FROM integration_customers WHERE channel = NEW.channel) BEGIN
  INSERT INTO integration_log (at, host, channel, what, value, was, by) VALUES (COALESCE(NEW.set_at, unixepoch()),
    (SELECT host FROM integration_customers WHERE channel = NEW.channel), NEW.channel,
    'channel.audience', NEW.audience, OLD.audience,
    COALESCE((SELECT by FROM integration_log_by WHERE id = 1), NEW.set_by));
END;
CREATE TRIGGER integration_log_catch AFTER INSERT ON integration_catches BEGIN
  INSERT INTO integration_log (at, host, channel, what, value, by) VALUES (COALESCE(NEW.added_at, unixepoch()), NEW.host, NEW.channel,
    'channel.catch', NEW.kind || ':' || NEW.value,
    COALESCE((SELECT by FROM integration_log_by WHERE id = 1), NEW.added_by));
END;
CREATE TRIGGER integration_log_uncatch AFTER DELETE ON integration_catches BEGIN
  INSERT INTO integration_log (host, channel, what, value, by) VALUES (OLD.host, OLD.channel,
    'channel.uncatch', OLD.kind || ':' || OLD.value, (SELECT by FROM integration_log_by WHERE id = 1));
END;

-- ---- Members ----------------------------------------------------------------------------------
CREATE TRIGGER integration_log_member AFTER INSERT ON integration_members BEGIN
  INSERT INTO integration_log (at, host, channel, what, value, who, ref, detail, by) VALUES (COALESCE(NEW.approved_at, unixepoch()),
    (SELECT host FROM integration_customers WHERE channel = NEW.channel), NEW.channel,
    'member.added', CASE NEW.auto WHEN 1 THEN 'auto' ELSE 'approved' END,
    (SELECT name FROM integration_actors WHERE channel = NEW.channel AND actor = NEW.actor),
    NEW.actor, NEW.via, COALESCE((SELECT by FROM integration_log_by WHERE id = 1), NEW.approved_by));
END;
CREATE TRIGGER integration_log_member_active AFTER UPDATE OF active ON integration_members
WHEN NEW.active IS NOT OLD.active BEGIN
  INSERT INTO integration_log (at, host, channel, what, value, was, who, ref, by) VALUES (COALESCE(CASE WHEN NEW.active_at IS NOT OLD.active_at THEN NEW.active_at END, unixepoch()),
    (SELECT host FROM integration_customers WHERE channel = NEW.channel), NEW.channel,
    'member.active', CASE NEW.active WHEN 1 THEN 'on' ELSE 'off' END,
    CASE OLD.active WHEN 1 THEN 'on' ELSE 'off' END,
    (SELECT name FROM integration_actors WHERE channel = NEW.channel AND actor = NEW.actor),
    NEW.actor, COALESCE((SELECT by FROM integration_log_by WHERE id = 1),
      CASE WHEN NEW.active_at IS NOT OLD.active_at THEN NEW.active_by END));
END;

-- ---- Access requests --------------------------------------------------------------------------
CREATE TRIGGER integration_log_request AFTER INSERT ON integration_requests BEGIN
  INSERT INTO integration_log (at, host, what, who, ref, detail) VALUES (COALESCE(NEW.requested_at, unixepoch()), NEW.host, 'request.asked',
    NEW.name, NEW.id, NEW.org_name);
END;
-- Decided (`request.approved`, `request.declined`), or asked again (`request.pending`).
CREATE TRIGGER integration_log_request_status AFTER UPDATE OF status ON integration_requests
WHEN NEW.status IS NOT OLD.status BEGIN
  INSERT INTO integration_log (at, host, channel, what, value, who, ref, detail, by) VALUES (COALESCE(CASE WHEN NEW.status = 'pending' THEN NEW.requested_at ELSE NEW.decided_at END, unixepoch()), NEW.host,
    NEW.channel, 'request.' || NEW.status,
    CASE WHEN NEW.decided_name = 'auto-approved' AND NEW.status = 'approved' THEN 'auto' END,
    NEW.name, NEW.id, CASE WHEN NEW.status = 'declined' THEN NEW.reason END,
    CASE WHEN NEW.status != 'pending' THEN COALESCE((SELECT by FROM integration_log_by WHERE id = 1),
      NEW.decided_by) END);
END;

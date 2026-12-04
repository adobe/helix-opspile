-- Configuration generations only. No enrollment, holder, broker, URL, grant or page text is
-- stored. A change away and back between two reads must still end the old session. Normal
-- message activity does not change an assignment, and changing one thread does not end another.
CREATE TABLE lease_policy_versions (
  scope TEXT NOT NULL,
  target TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (scope, target)
) WITHOUT ROWID;

-- A thread's assignment is versioned lazily on first authorized enrollment. Untracked
-- threads cost no additional writes on refile; deletion takes the version with the row.
ALTER TABLE threads ADD COLUMN lease_assignment TEXT;
CREATE TRIGGER lease_assignment_update AFTER UPDATE OF team, org, kind, source, tenant, channel_id, logical_thread ON threads
WHEN OLD.lease_assignment IS NOT NULL AND (NEW.team IS NOT OLD.team OR NEW.org IS NOT OLD.org
    OR NEW.kind IS NOT OLD.kind OR NEW.source IS NOT OLD.source OR NEW.tenant IS NOT OLD.tenant
    OR NEW.channel_id IS NOT OLD.channel_id OR NEW.logical_thread IS NOT OLD.logical_thread)
BEGIN
  UPDATE threads SET lease_assignment = lower(hex(randomblob(16))) WHERE thread = NEW.thread;
END;

CREATE TRIGGER lease_channel_insert AFTER INSERT ON agent_channels
BEGIN
  INSERT INTO lease_policy_versions VALUES ('channel', NEW.channel_id, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_channel_update AFTER UPDATE ON agent_channels
BEGIN
  INSERT INTO lease_policy_versions VALUES ('channel', NEW.channel_id, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_channel_delete AFTER DELETE ON agent_channels
BEGIN
  INSERT INTO lease_policy_versions VALUES ('channel', OLD.channel_id, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_team_insert AFTER INSERT ON agent_teams
BEGIN
  INSERT INTO lease_policy_versions VALUES ('team', NEW.team, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_team_update AFTER UPDATE ON agent_teams
BEGIN
  INSERT INTO lease_policy_versions VALUES ('team', NEW.team, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_team_delete AFTER DELETE ON agent_teams
BEGIN
  INSERT INTO lease_policy_versions VALUES ('team', OLD.team, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_image_insert AFTER INSERT ON agent_tool_options
WHEN NEW.tool = 'computer' AND NEW.name = 'image'
BEGIN
  INSERT INTO lease_policy_versions VALUES ('team', NEW.team, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_image_update AFTER UPDATE ON agent_tool_options
WHEN NEW.tool = 'computer' AND NEW.name = 'image'
BEGIN
  INSERT INTO lease_policy_versions VALUES ('team', NEW.team, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_image_delete AFTER DELETE ON agent_tool_options
WHEN OLD.tool = 'computer' AND OLD.name = 'image'
BEGIN
  INSERT INTO lease_policy_versions VALUES ('team', OLD.team, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_switch_insert AFTER INSERT ON agent_tool_switches
WHEN NEW.tool IN ('computer', 'local_browser')
BEGIN
  INSERT INTO lease_policy_versions VALUES (NEW.scope, NEW.target, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_switch_update AFTER UPDATE ON agent_tool_switches
WHEN NEW.tool IN ('computer', 'local_browser')
BEGIN
  INSERT INTO lease_policy_versions VALUES (NEW.scope, NEW.target, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER lease_switch_delete AFTER DELETE ON agent_tool_switches
WHEN OLD.tool IN ('computer', 'local_browser')
BEGIN
  INSERT INTO lease_policy_versions VALUES (OLD.scope, OLD.target, 1)
    ON CONFLICT(scope, target) DO UPDATE SET version = version + 1;
END;

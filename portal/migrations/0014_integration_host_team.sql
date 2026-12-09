-- An app delegated to a team (docs/PORTAL-INTEGRATION.md, "The Portal page"): the inbox's slug of
-- the team whose managers change the app's settings, its organizations and members, and decide
-- its access requests on the inbox's Portal page, besides the admin team; null, the admin team's
-- alone. Only the admin team sets it (src/portaladmin.js); a new organization's channel of the
-- app is filed under that team (src/integrationrequests.js `suggest`). The portal knows nothing
-- of the inbox's teams: it keeps the slug, and the inbox checks it is a team. `settings_by`,
-- `_at` say who set it, as the host's other settings.
ALTER TABLE integration_hosts ADD COLUMN team TEXT
  CHECK (team IS NULL OR (length(team) BETWEEN 1 AND 63 AND team NOT GLOB '*[^a-z0-9-]*'));

CREATE TRIGGER integration_log_host_team AFTER UPDATE OF team ON integration_hosts
WHEN NEW.team IS NOT OLD.team BEGIN
  INSERT INTO integration_log (at, host, what, value, was, by) VALUES (COALESCE(CASE WHEN NEW.settings_at IS NOT OLD.settings_at THEN NEW.settings_at END, unixepoch()), NEW.id, 'host.team',
    NEW.team, OLD.team, COALESCE((SELECT by FROM integration_log_by WHERE id = 1),
      CASE WHEN NEW.settings_at IS NOT OLD.settings_at THEN NEW.settings_by END));
END;

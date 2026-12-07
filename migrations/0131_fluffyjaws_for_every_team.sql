-- The global MCP server `fluffyjaws` (FluffyJaws, src/agent/globals.js) is on for every ops team:
-- on for every team there is, as it is for every new one (`newTeams`). A team or a channel that
-- has a switch for it already keeps it as it is, on or off. The admin team and a team's managers
-- turn it off, for the team or one channel, on the team's page. Every agent where it is on acts
-- as the person who connected it there (or as opspile's service app), which the page shows.
INSERT OR IGNORE INTO mcp_global_switches (server, scope, target, enabled, changed_by, changed_at)
  SELECT 'fluffyjaws', 'team', slug, 1, 'migration 0131', '2026-12-08T00:00:00Z' FROM teams;

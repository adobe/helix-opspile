-- The defaults of the thread agents' tools (src/agent/agenttools.js) and global MCP servers
-- (src/agent/globals.js), the same for every ops team:
--
-- - `membership` (the agent asks the platform's admin bot to add or remove channel members) and
--   `local_browser` (the agent asks to use a staff member's native browser, which each
--   session still asks that person for) are on for every team there is, as for every new one
--   (`newTeams`). A team or channel that has a switch for one already keeps it, on or off.
-- - `slack_channels` (Slack channel management, the slack-automation relay's MCP server) is on
--   for every team there is and every new one; only the admin team switches it.
-- - The computers have one image, `slicc` (scripts/computer-images.mjs, DEFAULT_IMAGE in
--   src/agent/image.js): the others are gone from the images bucket's index, so a team that had
--   chosen one has `slicc`. A team with no choice stored has the default, `slicc` too.
-- - The switches of `ask_bots`, a tool removed since (migration 0130 had turned it on for every
--   team), which nothing reads, are dropped.
INSERT OR IGNORE INTO agent_tool_switches (tool, scope, target, enabled, changed_by, changed_at)
  SELECT 'membership', 'team', slug, 1, 'migration 0168', '2026-12-17T00:00:00Z' FROM teams;
INSERT OR IGNORE INTO agent_tool_switches (tool, scope, target, enabled, changed_by, changed_at)
  SELECT 'local_browser', 'team', slug, 1, 'migration 0168', '2026-12-17T00:00:00Z' FROM teams;
INSERT OR IGNORE INTO mcp_global_switches (server, scope, target, enabled, changed_by, changed_at)
  SELECT 'slack_channels', 'team', slug, 1, 'migration 0168', '2026-12-17T00:00:00Z' FROM teams;
UPDATE agent_tool_options SET value = 'slicc', changed_by = 'migration 0168',
    changed_at = '2026-12-17T00:00:00Z'
  WHERE tool = 'computer' AND name = 'image' AND value <> 'slicc';
DELETE FROM agent_tool_switches WHERE tool = 'ask_bots';

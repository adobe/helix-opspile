-- Only the synthetic loopback D1, after applying the real inbox migrations.
INSERT INTO teams (slug, name) VALUES ('support', 'Support');
INSERT INTO people (id, name, email, staff) VALUES (1, 'Ada', 'ada@example.test', 1);
INSERT INTO team_members (team, person) VALUES ('support', 1);
INSERT INTO threads (thread, root_id, tenant, org, team, source, channel_id, path, updated_at)
  VALUES ('dev:a', 'a', 'fixture', 'acme', 'support', 'portal', 'one', 'a', 'now'),
         ('dev:b', 'b', 'fixture', 'acme', 'support', 'portal', 'one', 'b', 'now');
INSERT INTO agent_tool_options VALUES ('computer', 'support', 'image', 'slicc', 'Ada', 'now');
INSERT INTO agent_tool_switches VALUES ('computer', 'team', 'support', 1, 'Ada', 'now'),
  ('local_browser', 'team', 'support', 1, 'Ada', 'now');

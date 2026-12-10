-- The hierarchy of the experiments' metrics (src/experimentmetrics.js LEVELS; docs/ARCHITECTURE.md,
-- "The hierarchy of metrics"): what became of the threads (outcome), what the agent's work came to
-- (value), what moves first and often (leading), and what vetoes (guardrail). The metrics of the
-- threads' outcomes (src/experimentoutcomes.js), and of what leads to them, are new; the others
-- get their level in a new version each (a metric's versions are never changed: the plans keep the
-- one they copied). Where someone saved a later version of one, its level goes on that one.
INSERT INTO experiment_metrics (id, version, def, at, by) VALUES
('resolved_week', 1, '{"label":"Resolved within a week","description":"Of the threads the customer wrote in during the window, a week old: those resolved within the week of it (a staff ✅ on the root, or the agent''s resolution).","num":"resolved","den":"resolve_threads","type":"proportion","better":"higher","format":"pct","scale":1,"level":"outcome"}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL),
  ('answered_day', 1, '{"label":"Answered within a day","description":"Of the threads the customer wrote in during the window, a day old: those our side answered within the day (a person''s post, a draft sent, the agent''s own post).","num":"answered","den":"answer_threads","type":"proportion","better":"higher","format":"pct","scale":1,"level":"outcome"}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL),
  ('cost_per_resolved', 1, '{"label":"Cost per resolved thread","description":"Bedrock per thread resolved within a week: what an outcome costs. The window''s cost over the threads a week old, so while the window runs, and for a week after it, it reads high, and falls as its last threads come of age (the scorecard says when it is final): compare the arms by it, both alike, not its value with a cost.","num":"bedrock_usd","den":"resolved","type":"ratio","better":"lower","format":"usd","scale":1,"level":"outcome"}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL),
  ('engaged_replied_share', 1, '{"label":"Engaged, then answered","description":"Of the threads where someone engaged the agent (its sidebar, or a decision on its draft), those where that person answered the customer within the day of it (a draft they sent is that answer). Conditional on the engagement, which the arm may change: it explains, it judges nothing.","num":"engaged_replied","den":"engaged","type":"proportion","better":"higher","format":"pct","scale":1,"level":"value"}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL),
  ('engagement_share', 1, '{"label":"Agent engagement","description":"Of the threads the customer wrote in during the window, two days old: those where someone on the team engaged the agent within the day after (a sidebar message, or a decision on its draft).","num":"engaged","den":"engage_threads","type":"proportion","better":"higher","format":"pct","scale":1,"level":"leading"}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL),
  ('draft_change', 1, '{"label":"Text changed in sent drafts","description":"How much of an accepted draft''s text a person changed before sending it, on average: how close the agent came.","num":"draft_change","den":"drafts_accepted","type":"ratio","better":"lower","format":"pct","scale":1,"level":"leading"}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL),
  ('agent_actions_per_thread', 1, '{"label":"Agent actions per thread","description":"Knowledge commits, resolutions and follow-ups together, per thread with a message in the window: each too rare to judge by alone.","num":"agent_actions","den":"threads","type":"ratio","better":"higher","format":"number","scale":1,"level":"leading"}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL);

WITH levels (id, level) AS (VALUES
  ('acceptance', 'value'), ('cost_per_accepted_draft', 'value'), ('cost_per_reply', 'value'),
  ('knowledge_per_thread', 'leading'), ('resolutions_per_thread', 'leading'),
  ('followups_per_thread', 'leading'), ('cost_per_m_prompt', 'leading'),
  ('cache_hit_rate', 'leading'), ('tool_error_rate', 'guardrail'), ('open_share', 'guardrail'),
  ('waiting_share', 'guardrail'))
INSERT INTO experiment_metrics (id, version, def, at, by)
SELECT m.id, m.version + 1, json_set(m.def, '$.level', l.level), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL
FROM experiment_metrics m JOIN levels l ON l.id = m.id
WHERE m.version = (SELECT MAX(n.version) FROM experiment_metrics n WHERE n.id = m.id);

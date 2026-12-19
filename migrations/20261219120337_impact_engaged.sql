-- Worked with opspile, counted whenever it was (src/impact.js `engagedAt`; docs/ARCHITECTURE.md,
-- "Impact"): not only Adobe's first reply, but any time someone from Adobe worked the case with
-- opspile. A new version of opspile_share (a metric's versions are never changed: the plans keep
-- the one they copied), the share of the case-days after the first reply that were, and a new
-- version of deescalation_pace.
INSERT INTO experiment_metrics (id, version, def, at, by)
SELECT 'opspile_share', MAX(version) + 1, '{"label":"Worked with opspile","description":"Of the cases Adobe answered, those anyone from Adobe worked with opspile at any time: a post on a day they used it, a post sent from it or by the agent, a message to its agent, a decision on its draft. Whether the arm brings people to opspile.","num":"impact_engaged","den":"impact_answered","type":"proportion","better":"higher","format":"pct","scale":1,"level":"leading"}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL
FROM experiment_metrics WHERE id = 'opspile_share';
INSERT INTO experiment_metrics (id, version, def, at, by) VALUES
('opspile_time', 1, '{"label":"Time worked with opspile","description":"Of the case-days after Adobe''s first reply (each case followed for up to 30 days), those after it was first worked with opspile: how much of a case''s life opspile is in.","num":"impact_engaged_days","den":"impact_followed_days","type":"ratio","better":"higher","format":"pct","scale":1,"level":"leading"}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL);

-- De-escalation from the first time a case was high or critical, not only at Adobe's first reply
-- (src/impact.js `caseRows`): new facts, and a new version of deescalation_pace. The first
-- version keeps its facts (`impact_calmed`, `impact_escalated_days`, from the first reply).
INSERT INTO experiment_metrics (id, version, def, at, by)
SELECT 'deescalation_pace', MAX(version) + 1, '{"label":"De-escalation pace","description":"Of the cases ever high or critical: those that calmed (their urgency fell) or were resolved, per case-day escalated, from the first time they were high or critical. The Impact view''s faster de-escalation; few cases, so for large experiments.","num":"impact_calmed_any","den":"impact_escalated_any_days","type":"ratio","better":"higher","format":"number","scale":1,"level":"outcome"}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL
FROM experiment_metrics WHERE id = 'deescalation_pace';

-- How opspile gets support cases moving (src/impact.js; docs/ARCHITECTURE.md, "Impact"): when
-- someone used opspile, how they posted, what was judged of each thread and when, and which tools
-- each thread's agent used. Every table is append-only and idempotent (INSERT OR IGNORE on its
-- key): a redelivered queue job, a retry or two tabs at once write the same row once, and nothing
-- is read before it is written.

-- The days someone used opspile: signed in to a page, did something there, or called a tool from
-- an MCP client (src/usage.js `noteSignin`). One row per person, UTC day and way in (`via`: web,
-- mcp; `trace` for the days before this was recorded, inferred below from what people did in the
-- inbox, so some of those days are missed). `at` the first time that day.
CREATE TABLE signins (
  person INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  via TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (person, day, via)
) WITHOUT ROWID;
CREATE INDEX signins_day ON signins(day);

INSERT OR IGNORE INTO signins (person, day, via, at)
SELECT w.person, substr(w.updated_at, 1, 10), 'trace', MIN(w.updated_at) FROM watermarks w
WHERE w.via = 'open' GROUP BY w.person, substr(w.updated_at, 1, 10);
INSERT OR IGNORE INTO signins (person, day, via, at)
SELECT d.person, substr(d.at, 1, 10), 'trace', MIN(d.at) FROM draft_events d
JOIN people p ON p.id = d.person
WHERE d.by_agent = 0 AND d.action IN ('saved', 'sent', 'discarded')
GROUP BY d.person, substr(d.at, 1, 10);
INSERT OR IGNORE INTO signins (person, day, via, at)
SELECT s.person, substr(s.at, 1, 10), 'trace', MIN(s.at) FROM sidebar_messages s
JOIN people p ON p.id = s.person
WHERE s.role = 'person' GROUP BY s.person, substr(s.at, 1, 10);
INSERT OR IGNORE INTO signins (person, day, via, at)
SELECT a.person, substr(a.at, 1, 10), 'trace', MIN(a.at) FROM app_posts a
GROUP BY a.person, substr(a.at, 1, 10);

-- What people posted from opspile (src/usage.js `notePost`): the inbox's reply box or an MCP
-- client (`via`), as themselves or as the opspile app (`how`). A post of theirs that is not here
-- (`messages.person`) was written in Slack or Teams itself. Only ids, never the text.
CREATE TABLE person_posts (
  person INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  id TEXT NOT NULL,                   -- the platform's message id
  thread TEXT,                        -- the inbox entry posted in; NULL for a post in a channel
  via TEXT NOT NULL,                  -- inbox | mcp
  how TEXT NOT NULL,                  -- me | app
  at TEXT NOT NULL,
  PRIMARY KEY (person, via, id)
) WITHOUT ROWID;
CREATE INDEX person_posts_at ON person_posts(at);

-- Every judgement of whether a thread is resolved and how urgent it is, with the time of the
-- conversation it judges (`through`), so that one is never lost to the next (`labels` and
-- `agent_labels` keep the latest only). `source`:
-- - clef: each label (src/label.js), `through` the latest message Clef read, `value` its
--   resolved_p or urgency (0 to 3); a question Clef failed to answer writes nothing;
-- - agent: the thread agent's resolve_thread and label_thread (src/agentlabels.js), `value` 1 or 0
--   (taken back), or the urgency it gave, NULL where it gave back its answer;
-- - check: a ✅ or ✔️ (src/threads.js), `who` the reaction's user_key, `message` the message it
--   is on, `value` 1, or 0 once taken off; whose it was, staff or not, is read when it is used.
-- `at` is when it was written. A judgement written again (a job redelivered) keeps the first.
CREATE TABLE judgements (
  thread TEXT NOT NULL,
  question TEXT NOT NULL,             -- resolved | urgency
  source TEXT NOT NULL,               -- clef | agent | check
  who TEXT NOT NULL DEFAULT '',
  through TEXT NOT NULL,
  value REAL,
  message TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (thread, question, source, who, through)
) WITHOUT ROWID;
CREATE INDEX judgements_through ON judgements(through);

-- The judgements there were: each label's latest, the agents' latest and their resolutions and
-- reopenings, and the ✅ there are. History before this migration is lost: an older thread's
-- judgement is the one it has now, at the time of the message it was made for.
INSERT OR IGNORE INTO judgements (thread, question, source, who, through, value, at)
SELECT l.thread, 'resolved', 'clef', '', l.labeled_through, l.resolved_p, l.labeled_at
FROM labels l JOIN threads t ON t.thread = l.thread
WHERE t.kind = 'channel' AND l.resolved_p IS NOT NULL;
INSERT OR IGNORE INTO judgements (thread, question, source, who, through, value, at)
SELECT l.thread, 'urgency', 'clef', '', l.labeled_through, l.urgency, l.labeled_at
FROM labels l JOIN threads t ON t.thread = l.thread
WHERE t.kind = 'channel' AND l.urgency IS NOT NULL;
INSERT OR IGNORE INTO judgements (thread, question, source, who, through, value, at)
SELECT thread, question, 'agent', '', at,
  CASE question WHEN 'resolved' THEN 1 ELSE CAST(value AS REAL) END, at
FROM agent_labels WHERE question IN ('resolved', 'urgency');
INSERT OR IGNORE INTO judgements (thread, question, source, who, through, value, at)
SELECT agent, 'resolved', 'agent', '', at, CASE action WHEN 'resolve' THEN 1 ELSE 0 END, at
FROM agent_actions WHERE action IN ('resolve', 'unresolve') AND agent NOT LIKE 'kb:%';
INSERT OR IGNORE INTO judgements (thread, question, source, who, through, value, message, at)
SELECT thread, 'resolved', 'check', user_key, at, 1, message, at FROM reactions
WHERE at IS NOT NULL AND emoji IN ('white_check_mark', 'heavy_check_mark', char(9989),
  char(10004), char(9989, 65039), char(10004, 65039));

-- The tools each thread's agent used, by their first call (src/agent/tooluse.js): a model's call
-- and a script's, by the tool's name. Before this migration, what their records show: the
-- knowledge written, resolutions, labels, titles, drafts, questions, requests and watches.
CREATE TABLE agent_tool_uses (
  thread TEXT NOT NULL,               -- the agent: its inbox entry's key
  tool TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (thread, tool)
) WITHOUT ROWID;
CREATE INDEX agent_tool_uses_at ON agent_tool_uses(at);

INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at)
SELECT agent, CASE action WHEN 'resolve' THEN 'resolve_thread' WHEN 'unresolve' THEN 'resolve_thread'
    WHEN 'label' THEN 'label_thread' WHEN 'title' THEN 'set_title' ELSE action END, MIN(at)
FROM agent_actions WHERE agent NOT LIKE 'kb:%' GROUP BY 1, 2;
INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at)
SELECT thread, CASE action WHEN 'saved' THEN 'update_draft' WHEN 'posted' THEN 'post_message'
    ELSE 'discard_draft' END, MIN(at)
FROM draft_events WHERE by_agent = 1 AND action IN ('saved', 'posted', 'discarded') GROUP BY 1, 2;
INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at)
SELECT agent_thread, 'read_any_thread', MIN(at) FROM agent_thread_reads GROUP BY 1;
INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at)
SELECT from_agent, 'tell_thread_agent', MIN(at) FROM agent_tells GROUP BY 1;
INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at)
SELECT thread, 'ask_teammate', MIN(asked_at) FROM questions GROUP BY 1;
INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at)
SELECT thread, 'request_bash', MIN(created_at) FROM bash_requests GROUP BY 1;
INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at)
SELECT thread, 'request_tool', MIN(created_at) FROM tool_requests GROUP BY 1;
INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at)
SELECT thread, 'request_browser', MIN(created_at) FROM browser_requests GROUP BY 1;
INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at)
SELECT watcher, 'watch_related', MIN(set_at) FROM agent_watches GROUP BY 1;
INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at)
SELECT thread, 'send_feedback', MIN(created_at) FROM agent_feedback WHERE thread IS NOT NULL
GROUP BY 1;

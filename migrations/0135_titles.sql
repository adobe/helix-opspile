-- A thread's title, as its label jobs and its agent write it (src/label.js `titleThread`,
-- `setTitle`; docs/STATE-MACHINES.md, "Thread title"). The title model drafts one, and Clef is
-- asked whether it fits the messages; one it rejects is no title.
-- - `title_by`: `agent` once the thread's agent set the title (set_title, src/agent/tools.js). It
--   holds: no label job writes the title again, until the agent sets another.
-- - `title_wanted`: when Clef rejected a draft and no title it accepts was left (the label's
--   time), kept by the next rejections; cleared by a title it accepts and by the agent's.
-- - `title_asked`: when the thread's agent was asked for a title for that `title_wanted`
--   (src/agent/stub.js `askForTitle`): it is asked once per mark.
ALTER TABLE labels ADD COLUMN title_by TEXT;
ALTER TABLE labels ADD COLUMN title_wanted TEXT;
ALTER TABLE labels ADD COLUMN title_asked TEXT;

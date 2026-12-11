-- How likely a person is to leave an agent's question without an answer (src/questions.js
-- `missOdds`), read when an agent asks them (src/agent/question.js `askTeammate`) and when it lists
-- the experts of its thread: one pass over the agent questions of the last months, everyone's and
-- theirs at once, that this index covers. An admin's questions (`asked_by`) do not count.
CREATE INDEX questions_asked ON questions(asked_at, email, status, deadline, decided_at)
  WHERE asked_by IS NULL;

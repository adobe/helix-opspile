-- The version of its message each row of `agent_withheld` is of, as the agent's verdict is
-- (src/agent/withheld.js): the edit's time (the message's `editedAt`), or NULL as posted. A
-- release is of that version: an edit after it is checked again, and a check that flags it
-- makes the row the edit's, withheld, to be released again (its `released_*` cleared); one that
-- passes it deletes the row. The inbox shows a row only beside the version it is of. The rows
-- kept before this are of the message as posted, as their verdicts mostly are; one that is not
-- is made the version its verdict is of the next time the agent checks the message.
ALTER TABLE agent_withheld ADD COLUMN edited TEXT;

-- The personal list fades channels the viewer last posted or was mentioned in long ago
-- (src/shares.js `inPersonalInbox`): their recent messages by `(person, at)`, covering the channel
-- and the thread, so that neither the recent channels nor the viewer's own threads read the
-- messages table. (mentions already has `mentions_person (person, at)`, migration 0004.)
CREATE INDEX IF NOT EXISTS messages_person_at ON messages(person, at, source, channel_id, thread);

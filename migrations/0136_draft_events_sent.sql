-- The accepted drafts of a person (src/drafted.js): their `sent` events, found by who sent them,
-- for the order of the personal view's customer column (src/standing.js), which reads them on
-- every first page. draft_events_at would read every event of 90 days, everyone's.
CREATE INDEX IF NOT EXISTS draft_events_sent ON draft_events(person, at) WHERE action = 'sent';

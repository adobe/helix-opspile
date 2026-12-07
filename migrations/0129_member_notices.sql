-- Who was added to a Teams team or left it, as its notices say (src/membernotices.js): the
-- latest of each user of each team. A notice changes channel_members at once, and a listing of
-- the team's members that may not show it yet (Graph is a few minutes behind) does not undo it.
CREATE TABLE member_notices (
  source TEXT NOT NULL,
  tenant TEXT NOT NULL,
  group_id TEXT NOT NULL,             -- the Teams team
  user_id TEXT NOT NULL,
  added INTEGER NOT NULL,             -- 1: added or joined; 0: removed or left
  at TEXT NOT NULL,                   -- when the notice was posted
  PRIMARY KEY (source, tenant, group_id, user_id)
) WITHOUT ROWID;

-- When the listing that channel_members holds began. members_at is the last attempt, failed or
-- not, and a claim moves it before the listing starts.
ALTER TABLE channels ADD COLUMN members_from TEXT;
UPDATE channels SET members_from = members_at
  WHERE members_at IS NOT NULL AND members_error IS NULL;

-- What kind of channel a Teams channel is (Graph's membershipType: standard, private or shared),
-- from its lookup (src/lookup.js). Only a standard channel's members are its team's: a private or
-- shared one has members of its own, which no listing here reads. NULL until the next lookup
-- (a day at most once a message comes in), and for the other platforms.
ALTER TABLE channels ADD COLUMN membership TEXT;
UPDATE channels SET membership = 'shared' WHERE source = 'teams' AND shared = 1;

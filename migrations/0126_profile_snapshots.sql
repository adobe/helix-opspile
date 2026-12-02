-- The overviews of teams and customers as the cron last counted them (src/profilesnapshots.js),
-- and the admin team's partner pairs (kind 'partners'). Numbers and names only, as the pages
-- show them: no message text, no mail address.
CREATE TABLE profile_snapshots (
  kind TEXT NOT NULL,
  slug TEXT NOT NULL,
  -- When it was counted (ms), and the Monday of the last week of its window.
  at INTEGER NOT NULL,
  week TEXT NOT NULL,
  -- A digest of what people change that it was counted with (its name, members, decisions).
  inputs TEXT NOT NULL,
  numbers TEXT NOT NULL,
  PRIMARY KEY (kind, slug)
);

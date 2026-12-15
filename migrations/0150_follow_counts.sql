-- What a follow catches (src/followcounts.js): a snapshot a day of the threads each followed
-- technology and area catches, and what the teams that follow one are told when that moves or
-- its target is gone (docs/ARCHITECTURE.md, "What a follow catches";
-- docs/models/FollowCounts.tla).
--
-- A snapshot is one row of `follow_snapshots` and one of `follow_counts` per target, written in
-- one batch, so a day has all its counts or none: `since`, the window's start (the last 26
-- weeks, by the entry's member threads' `root_at`); `total`, the conversations of it, and
-- `relabeled`, those of them labeled again since the previous snapshot with no message since (a
-- relabel); `catalog`, JSON `{ team: catalog_commit }` of the teams' knowledge bases then, to
-- tell a compile since. `reported_at` is written after its reports are filed, so a run that died
-- in between files them on the next run. A count of `gone` is of a target that is no team's
-- (a technology no team's `tech_stack` has and no `tech_moves` maps, an area no team's `areas`
-- has). The newest snapshots are kept; a failed count writes none. A snapshot whose reports
-- failed keeps the latest failure (`failed_at`, `error`) until they are filed: the error is
-- logged once a day per snapshot, and it is tried again on every run.
CREATE TABLE follow_snapshots (
  day TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  since TEXT NOT NULL,
  total INTEGER NOT NULL,
  relabeled INTEGER NOT NULL,
  catalog TEXT NOT NULL DEFAULT '{}',
  reported_at TEXT,
  failed_at TEXT,
  error TEXT
);
CREATE TABLE follow_counts (
  day TEXT NOT NULL REFERENCES follow_snapshots(day) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('tech', 'area')),
  target TEXT NOT NULL,
  threads INTEGER NOT NULL,
  gone INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind, target)
);
-- What a team that follows a target is told, a thread of its inbox for its managers
-- (`request:follow:<id>`, src/requestthreads.js): `moved`, what it catches went from `before`
-- (the snapshot of `since_day`) to `after` (of `day`), with the likely `cause` (JSON: `catalog`,
-- the teams whose catalog or areas were compiled since; `relabeled` and `total`); or `gone`,
-- its target is no team's any more. Open until a manager says they saw it (`seen`), keeps a gone
-- follow (`kept`: not told again while it stays gone) or unfollows it (`unfollowed`, also when the
-- follow ends elsewhere); a gone one is `back` once its target is a team's again. One whose
-- follow the compile moved to another id (`tech_moves`, `topic_moves`: a file that lists the old
-- id in `moved_from`) is `moved`, to `moved_to`, the id the team follows now. One per team,
-- target and snapshot for a move, one open or kept per team and target for a gone one: two cron
-- runs at once file one.
CREATE TABLE follow_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team TEXT NOT NULL REFERENCES teams(slug) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('tech', 'area')),
  target TEXT NOT NULL,
  what TEXT NOT NULL CHECK (what IN ('moved', 'gone')),
  day TEXT NOT NULL,
  since_day TEXT,
  before INTEGER,
  after INTEGER,
  cause TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'seen', 'kept', 'unfollowed', 'back', 'moved')),
  moved_to TEXT,
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX follow_reports_moved ON follow_reports(team, kind, target, day)
  WHERE what = 'moved';
CREATE UNIQUE INDEX follow_reports_gone ON follow_reports(team, kind, target)
  WHERE what = 'gone' AND status IN ('open', 'kept');
CREATE INDEX follow_reports_team ON follow_reports(team, status, created_at);

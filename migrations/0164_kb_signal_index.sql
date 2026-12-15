-- Discovery only. One atomic snapshot per KB in the inbox DB, not a subscription in SIGNALS.
-- A failed read records the attempt, never a new commit or an empty set of references.
CREATE TABLE kb_signal_index (
  repo TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  checked_at TEXT NOT NULL,
  head TEXT,
  refs TEXT NOT NULL DEFAULT '[]',
  problem TEXT
);

-- Kind is a connector key, not a SQL enum. The identity of a feed is (kind, url); the scope
-- comes from the KB, never the document. Exclude retired repos even before the next sweep.
CREATE VIEW kb_signal_scopes AS
  SELECT repo, kind, slug, entries FROM knowledge_bases
  WHERE (kind = 'team' AND slug IN (SELECT slug FROM teams))
     OR (kind = 'org' AND slug NOT IN (SELECT slug FROM org_merges));

CREATE VIEW kb_signal_refs AS
  SELECT k.repo, k.kind || ':' || k.slug AS scope, r.value ->> 'path' AS path,
    r.value ->> 'kind' AS kind, r.value ->> 'url' AS url
  FROM kb_signal_scopes k JOIN kb_signal_index i ON i.repo = k.repo, json_each(i.refs) r;

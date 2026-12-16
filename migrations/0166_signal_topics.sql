-- A Product Area can map its feeds to Clef topics without moving the page. Existing snapshots
-- have no topics field: keep their path-based matching and one row per reference.
DROP VIEW kb_signal_refs;
CREATE VIEW kb_signal_refs AS
  SELECT k.repo, k.kind || ':' || k.slug AS scope, r.value ->> 'path' AS path,
    r.value ->> 'kind' AS kind, r.value ->> 'url' AS url, r.value ->> 'topics' AS topics
  FROM kb_signal_scopes k JOIN kb_signal_index i ON i.repo = k.repo, json_each(i.refs) r;

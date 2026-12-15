-- The follow model (src/followmodel.js): the odds that someone works on a product, a topic or a
-- customer next month, from what their posts said before, for the suggestions of what to follow
-- (src/followsuggest.js). Fit by the cron once the newest is a day old (src/followmodels.js); the
-- suggestions use the newest, and the newest few are kept. Weights, means and spreads only,
-- nothing of anyone.
CREATE TABLE follow_models (
  id INTEGER PRIMARY KEY,
  built_at TEXT NOT NULL,
  examples INTEGER NOT NULL,          -- candidates it learnt from
  positives INTEGER NOT NULL,         -- of them, replied in after the cut
  auc REAL,                           -- on the people held out; null untested
  model TEXT NOT NULL                 -- JSON: src/followmodel.js fitFollows; null when too little
);
CREATE INDEX follow_models_built ON follow_models(built_at);

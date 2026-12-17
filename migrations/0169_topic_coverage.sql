-- How much of its area a candidate topic would cover (src/topiccoverage.js): the threads of its
-- area of the last 26 weeks that no confirmed topic of it covers, as the batch that wrote the row
-- counted them (a map's reconcile, or its split), fixed for the row's life. The cron takes a
-- map's candidates by it times their customers (`RANK`), after the turns of those whose check or
-- write failed. A part of a topic's split has 0 (its threads are its topic's already); a row
-- from before, or of a reconcile whose count failed, has none and goes by its customers.
ALTER TABLE topic_candidates ADD COLUMN uncovered INTEGER;

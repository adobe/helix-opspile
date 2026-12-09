-- Whether someone uses the inbox (src/inboxinvite.js `USES_INBOX`) asks whether they posted from
-- it: by person, which the index on (thread, person) does not answer without reading every row.
CREATE INDEX app_posts_person ON app_posts(person);

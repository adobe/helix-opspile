-- The folders of channels where some of a thread's files may be, besides its path (a JSON array;
-- NULL for none): written before they are moved, so that a message or a `refile` job whose
-- isolate goes away half way leaves them on record for whatever comes next (src/refile.js,
-- docs/models/Refile.tla). A message adds the folder its row named before, where it files the
-- thread elsewhere (src/threads.js); a job adds the one it moves the files to, and takes away
-- what it moved once the row names their new folder.
ALTER TABLE threads ADD COLUMN refile_from TEXT;

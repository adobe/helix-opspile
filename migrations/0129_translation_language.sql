-- The language the model found a translated text written in (src/translate.js `translateDraft`):
-- a draft's, whose language Clef does not read, keyed `<entry>|draft`. NULL for the messages'
-- translations, whose language is the thread's (labels.language).
ALTER TABLE translations ADD COLUMN language TEXT;

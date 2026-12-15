-- A person's accounts, by person: the name their cards show (src/personsql.js `NAME`, where their
-- row has none), which the sidebar, the drafts and the agents' questions read for everyone they
-- show, and `nameFill` asks when it names a row. Only accounts of a person: a customer's have none.
CREATE INDEX identities_person ON identities(person) WHERE person IS NOT NULL;

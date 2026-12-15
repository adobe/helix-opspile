-- A browser request's sites and scopes (src/browserrequests.js, wasi-slicc 1.89.0's lease scopes):
-- what the agent asks for, shown on its card for whoever connects their browser, and what native
-- granted of it while its lease runs. `allow` and `scope_kind` stay the first site.
--
-- sites: JSON, the https origins or exact URLs, 1 to 8 (NULL before this: `allow` alone).
-- can: JSON, the scopes in native's order, "read" first: read, interact, eval, storage (NULL
--   before this: read alone).
-- granted: JSON `{ "sites": [{ "kind", "url" }], "can": [...] }`, what the running lease holds,
--   written at approval and at each change since (the operator's console), with `expires_at`.
ALTER TABLE browser_requests ADD COLUMN sites TEXT;
ALTER TABLE browser_requests ADD COLUMN can TEXT;
ALTER TABLE browser_requests ADD COLUMN granted TEXT;

-- Product icons (src/techicon.js, docs/ARCHITECTURE.md "A product's icon"): the pictures of the
-- teams' catalogs, `products/<id>.png` (or .jpg, .webp, .gif) beside `products/<id>.md` of a
-- team's knowledge base, compiled with the catalog (src/catalog.js storeCatalog) from the same
-- commit. `tech` is the catalog id the picture is of: a technology, or a vendor or a product that
-- only groups features, which are no row of tech_stack; `hash` its blob, which
-- GET /api/tech-icon/<team>/<hash> serves. A technology without one of its own shows its
-- product's, else its vendor's, of any team (the admin team's first).
CREATE TABLE tech_icons (
  team TEXT NOT NULL,
  tech TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (team, tech)
);
CREATE INDEX tech_icons_hash ON tech_icons (team, hash);

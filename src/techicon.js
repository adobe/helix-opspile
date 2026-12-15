/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { PRODUCT_ICON } from './agent/okf.js';

/*
 * A product's icon (docs/ARCHITECTURE.md, "A product's icon"): a picture beside a concept of a
 * team's catalog (src/catalog.js), `products/<id>.png` (or .jpg, .webp, .gif) beside
 * `products/<id>.md`, of Adobe's products and other companies' alike, and of a vendor
 * (`products/github.png`) or a product that only groups features (`products/adobe/aem-sites.png`).
 * The team's knowledge-base agent sets it in a conversation of the team's page (`product_icon`,
 * src/agent/tools.js), and someone on the team with the MCP server's `set_tech_icon`
 * (src/mcp-tools.js): written as every change of the knowledge base is (src/agent/kbwrite.js: a
 * commit, a `log.md` line), only as a PNG, JPEG, WebP or GIF by its bytes, at most 256 KB
 * (src/orgicon.js `iconImage`: an SVG or a page is refused, a browser could run it).
 *
 * The catalog's compile keeps them in `tech_icons` (migration 0144), from the same commit as the
 * rest, so a revert or a push from outside lands too (src/catalogsync.js). The inbox shows a
 * technology with its own icon, else its product's, else its vendor's (`iconFor`), of any team's
 * catalog, the admin team's first: an icon of `adobe/aem-sites` is every feature's of Experience
 * Manager Sites that has none of its own. `GET /api/tech-icon/<team>/<hash>` serves the picture
 * to anyone signed in, as the customers' icons are (src/orgicon.js `pictureResponse`).
 *
 * Here: the addresses and which icon a technology shows, which every reader imports;
 * src/techiconfile.js has the files, how they are written and served.
 */

export const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const BLOB = /^[0-9a-f]{40}$/;
const PATH = '/api/tech-icon/';
export const PRODUCTS = 'products';

/** Whether `tech` is an id an icon may be of: a catalog concept's path, one to three segments. */
export const iconableId = (tech) => PRODUCT_ICON.test(`${PRODUCTS}/${tech}.png`);

/** The address the inbox shows a team's icon file `hash` at, on its own origin; null for none. */
export const techIconUrl = (team, hash) => (SLUG.test(String(team)) && BLOB.test(String(hash))
  ? `${PATH}${team}/${hash}` : null);

/**
 * Every icon of the teams' catalogs, `Map<id, url>`: of an id two teams' catalogs have an icon
 * of, the admin team's, else the first team's by name.
 */
export async function techIcons(env) {
  if (!env?.DB) {
    return new Map();
  }
  const { results } = await env.DB.prepare(`SELECT team, tech, hash FROM tech_icons
    ORDER BY team = 'admin' DESC, team`).all().catch(() => ({ results: [] }));
  const out = new Map();
  for (const r of results || []) {
    const url = techIconUrl(r.team, r.hash);
    if (url && !out.has(r.tech)) {
      out.set(r.tech, url);
    }
  }
  return out;
}

/**
 * Whose icon the inbox shows technology `tech` with (`icons`, techIcons'): the id of its own,
 * else of its product (`adobe/aem-sites` of `adobe/aem-sites/edge-delivery`), else of its vendor
 * (`adobe`); null for none. A category has its own only.
 */
export function iconSource(tech, icons) {
  const segs = String(tech || '').split('/');
  for (let n = segs.length; n >= 1; n -= 1) {
    const id = segs.slice(0, n).join('/');
    if (id === 'categories') {
      return null;
    }
    if (icons && icons.has(id)) {
      return id;
    }
  }
  return null;
}

/** The icon the inbox shows technology `tech` with (iconSource's), or null. */
export const iconFor = (tech, icons) => {
  const id = iconSource(tech, icons);
  return id ? icons.get(id) : null;
};

/**
 * The catalog id whose icon stands for `row`'s product (a tech_stack row's `tech` and `kind`): a
 * feature's product (`adobe/aem-sites` of `adobe/aem-sites/edge-delivery`), an Adobe product
 * itself, another company's its vendor (`github` of `github/github`), a category itself.
 */
export function productIdOf({ tech, kind }) {
  const segs = String(tech || '').split('/');
  if (kind === 'Feature') {
    return segs.slice(0, 2).join('/');
  }
  if (kind === 'Product' && segs[0] !== 'adobe') {
    return segs[0];
  }
  return String(tech || '');
}

/**
 * What every page shows the technologies with (iconFor), from one read of each table:
 * `{ tech: { [id]: url }, product: { [product name]: url } }`, the products by the names
 * tech_stack groups them under (`product`), as the Topics page and the overviews group them. Empty
 * where no catalog has an icon, without reading tech_stack.
 */
export async function iconMaps(env) {
  const icons = await techIcons(env);
  if (!icons.size) {
    return { tech: {}, product: {} };
  }
  const [{ results }, { results: moved }] = await Promise.all([
    env.DB.prepare(`SELECT tech, kind, product FROM tech_stack
      ORDER BY team = 'admin' DESC, team`).all().catch(() => ({ results: [] })),
    // What labels from before a move name (src/catalog.js): the technology it is now.
    env.DB.prepare('SELECT old, tech FROM tech_moves').all().catch(() => ({ results: [] })),
  ]);
  const tech = {};
  const product = {};
  for (const r of results || []) {
    const own = iconFor(r.tech, icons);
    if (own && !tech[r.tech]) {
      tech[r.tech] = own;
    }
    const of = r.product && iconFor(productIdOf(r), icons);
    if (of && !product[r.product]) {
      product[r.product] = of;
    }
  }
  for (const m of moved || []) {
    if (!tech[m.old] && tech[m.tech]) {
      tech[m.old] = tech[m.tech];
    }
  }
  return { tech, product };
}

/** `rows` (`[{ tech, … }]`), each with the icon it shows (`icon`, iconMaps' `tech`), or null. */
export const withIcons = (rows, maps) => (rows || [])
  .map((r) => ({ ...r, icon: (r.tech && maps?.tech?.[r.tech]) || null }));

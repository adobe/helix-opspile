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

import { listFiles } from './agent/repos.js';
import { PRODUCT_ICON } from './agent/okf.js';
import { repoName } from './kb.js';
import { blobHash, iconImage, pictureResponse } from './orgicon.js';
import {
  BLOB, iconableId, PRODUCTS, SLUG,
} from './techicon.js';

/*
 * A product's icon files (src/techicon.js; docs/ARCHITECTURE.md, "A product's icon"): served
 * (`techIconResponse`), and written beside their concepts of a team's catalog (`setProductIcon`,
 * `removeProductIcon`) through the caller's write of the knowledge base: the team agent's
 * `product_icon` and the MCP server's `set_tech_icon`.
 */

/**
 * GET /api/tech-icon/<team>/<hash>: the picture `hash` of team `team`'s knowledge base, for anyone
 * signed in to the inbox, only while it is an icon of its catalog (`tech_icons`): any other
 * picture of it, or one of a commit since replaced, is none.
 */
export async function techIconResponse(env, team, hash, opts = {}) {
  const repo = SLUG.test(String(team)) && BLOB.test(String(hash)) ? repoName('team', team) : null;
  return pictureResponse(env, repo, hash, {
    ...opts,
    key: `https://opspile.cache/tech-icon/v1/${repo}/${hash}`,
    allowed: async () => Boolean(env.DB && await env.DB.prepare(`SELECT 1 FROM tech_icons
      WHERE team = ? AND hash = ? LIMIT 1`).bind(team, hash).first()),
  });
}

/**
 * The concept `tech` of a team's catalog in knowledge base `artifact`, and its icon files, as
 * they are at its head: `{ concept, icons: [{ path, hash }] }` (`concept` the path of its file,
 * or null), or `{ error }`.
 */
export async function productFiles(env, artifact, tech) {
  const id = String(tech || '').trim();
  if (!iconableId(id)) {
    return { error: `${id || '(none)'} is no id of the catalog: give one as products/ names it, such as github/github, adobe/aem-sites/edge-delivery or a vendor's, github` };
  }
  const segs = id.split('/');
  const dir = [PRODUCTS, ...segs.slice(0, -1)].join('/');
  const res = await listFiles(env, artifact, dir).catch((e) => ({ error: e.message }));
  if (res.error) {
    return /no such path/.test(res.error) ? { concept: null, icons: [] } : { error: res.error };
  }
  const entries = (res.entries || []).filter((e) => e.type !== 'tree');
  const concept = entries.find((e) => e.path === `${PRODUCTS}/${id}.md`);
  const icons = entries.filter((e) => PRODUCT_ICON.exec(e.path)?.[1] === id)
    .map((e) => ({ path: e.path, hash: e.hash }));
  return { concept: concept ? concept.path : null, icons };
}

/**
 * Makes picture `got` (`{ bytes, from }`, what src/orgicon.js `fetchIcon` gives, or `{ error }`)
 * the icon of `tech` in team `team`'s catalog: its file `products/<tech>.<ext>`, the others of
 * that id deleted, through `write(changes, message)` (a write of the knowledge base, as its
 * caller is). `{ path, commit }`, `{ same: true, path }` where it is that already, or `{ error }`.
 */
export async function setProductIcon(env, {
  team, tech, got, message = '', write,
}) {
  const artifact = repoName('team', team);
  if (!artifact) {
    return { error: 'no such team' };
  }
  const files = await productFiles(env, artifact, tech);
  if (files.error) {
    return files;
  }
  if (!files.concept) {
    return { error: `${PRODUCTS}/${tech}.md is no concept of ${artifact}: a product's icon goes beside its catalog file` };
  }
  const img = got && !got.error ? await iconImage(got.bytes) : (got || { error: 'there is no picture there' });
  if (img.error) {
    return { error: img.error };
  }
  const path = `${PRODUCTS}/${tech}.${img.ext}`;
  const hash = await blobHash(img.bytes);
  if (files.icons.length === 1 && files.icons[0].path === path && files.icons[0].hash === hash) {
    return { same: true, path };
  }
  const others = files.icons.filter((e) => e.path !== path)
    .map((e) => ({ path: e.path, delete: true }));
  const res = await write([{ path, bytes: img.bytes }, ...others], message || `Set the icon of ${tech} to ${got.from}`);
  if (res.error || res.conflict) {
    return { error: res.error || res.conflict };
  }
  return { path, commit: res.commit || null };
}

/**
 * Deletes the icon files of `tech` in team `team`'s catalog, through `write` as setProductIcon:
 * `{ removed: [path], commit }`, `{ removed: [] }` where it has none, or `{ error }`.
 */
export async function removeProductIcon(env, {
  team, tech, message = '', write,
}) {
  const artifact = repoName('team', team);
  if (!artifact) {
    return { error: 'no such team' };
  }
  const files = await productFiles(env, artifact, tech);
  if (files.error) {
    return files;
  }
  if (!files.icons.length) {
    return { removed: [] };
  }
  const res = await write(files.icons.map((e) => ({ path: e.path, delete: true })), message || `Remove the icon of ${tech}`);
  if (res.error || res.conflict) {
    return { error: res.error || res.conflict };
  }
  return { removed: files.icons.map((e) => e.path), commit: res.commit || null };
}

/**
 * The teams whose catalog has concept `tech` (a technology, or a vendor or grouping product of
 * theirs), the admin team's first: where an icon of it may go.
 */
export async function teamsWithConcept(env, tech) {
  const id = String(tech || '');
  const { results } = await env.DB.prepare(`SELECT DISTINCT team FROM tech_stack
    WHERE path IS NOT NULL AND (tech = ?1 OR SUBSTR(tech, 1, LENGTH(?1) + 1) = ?1 || '/')
    ORDER BY team = 'admin' DESC, team`).bind(id).all();
  return (results || []).map((r) => r.team);
}

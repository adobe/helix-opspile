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

import { listFiles, readBlobBytes } from './agent/repos.js';
import { ICON_FILES, isIcon } from './agent/okf.js';
import {
  DOMAIN, googleFavicon, sniff, UA,
} from './favicons.js';
import { icoToPng } from './ico.js';
import { repoName } from './kb.js';
import { forgetPartnerDomains } from './partners.js';

/*
 * A customer's icon from its knowledge base (docs/ARCHITECTURE.md, "A customer's own icon"). The
 * customer's knowledge-base agent sets it in a conversation of its page (`customer_icon`,
 * src/agent/tools.js), for those who may write that knowledge base: a picture at the root of
 * kb-org (`ICON_FILES`), written as every change of it is (src/agent/kbwrite.js: a commit, a
 * `log.md` entry), from a favicon, an image URL or a picture on the agent's computer.
 *
 * The write keeps `orgs.icon` with it (`syncOrgIcon`): the address this Worker serves the
 * picture at (`iconUrl`, `/api/org-icon/<slug>/<blob hash>`), so every page that shows an org's
 * icon shows it as any image URL; deleting the file takes it away again where it is still the
 * knowledge base's, and the inbox shows its usual mail domain's favicon. An icon the admin team
 * sets later is theirs.
 *
 * Only PNG, JPEG, WebP and GIF pictures are kept (an .ico as the PNG of its largest bitmap), by
 * their bytes, never what a server says they are: an SVG or a page could run in a browser. They
 * are served as what their bytes are, with nothing the browser may sniff, load or run.
 */

/** What a kept icon is served as, by its kind (src/favicons.js `sniff`). */
export const ICON_TYPE = {
  png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
};
/** The largest icon kept: as large as a favicon the proxy passes on. */
export const MAX_ICON_BYTES = 256 * 1024;
/** The largest download for one (an .ico of many sizes is larger than its PNG). */
export const MAX_FETCH_BYTES = 1024 * 1024;
const FETCH_MS = 8000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BLOB = /^[0-9a-f]{40}$/;
const PATH = '/api/org-icon/';
/** An icon's blob never changes: a year, in the browser and in the data center's cache. */
const KEPT_S = 365 * 24 * 60 * 60;
const NOT_FOUND_S = 300;
const SAFE = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'",
};

const kb = (n) => `${Math.ceil(n / 1024)} KB`;

/** The git blob hash of `bytes` (what a knowledge base's listing names a file by). */
export async function blobHash(bytes) {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head);
  all.set(bytes, head.length);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Whether `bytes` start as a page or markup does (`<`, after any blank and byte order mark). */
const markup = (bytes) => /^\s*</.test(new TextDecoder().decode(bytes.slice(0, 256)).replace(/^\uFEFF/, ''));

/** The extension a kept icon's file has, by its kind: `icon.png`, `products/<id>.webp`. */
export const ICON_EXT = {
  png: 'png', jpeg: 'jpg', webp: 'webp', gif: 'gif',
};

/**
 * Why `bytes` cannot be the icon file `path` (a customer's, `ICON_FILES`, or a product's,
 * src/agent/okf.js `PRODUCT_ICON`), or null: they are the kind its extension names, by their
 * bytes, and at most `MAX_ICON_BYTES`. src/agent/kbwrite.js holds every write of one to it.
 */
export function checkIcon(path, bytes) {
  if (!(bytes instanceof Uint8Array)) {
    return 'an icon is a picture, set with the knowledge base agent\'s customer_icon or product_icon, not written as text';
  }
  const type = sniff(bytes);
  const ext = String(path).split('.').pop();
  if (!ICON_TYPE[type] || ICON_EXT[type] !== ext) {
    return `not the ${ext.toUpperCase()} picture it is named for`;
  }
  return bytes.length > MAX_ICON_BYTES ? `an icon is at most ${kb(MAX_ICON_BYTES)}` : null;
}

/**
 * `bytes` as an icon: `{ type, bytes, path, ext }` (`path` the customer's icon file, `ext` its
 * extension, a product's icon's too), an .ico of bitmaps as the PNG of its
 * largest (src/ico.js), or `{ error }` for anything but a PNG, JPEG, WebP or GIF picture of at
 * most `MAX_ICON_BYTES`: an SVG or a page would run in a browser.
 */
export async function iconImage(bytes) {
  let b = bytes instanceof Uint8Array ? bytes : null;
  if (!b || !b.length) {
    return { error: 'there is no picture there' };
  }
  let type = sniff(b);
  if (type === 'ico') {
    b = await icoToPng(b).catch(() => null);
    if (!b) {
      return { error: 'an .ico with no picture the inbox can read' };
    }
    type = 'png';
  }
  if (type === 'svg') {
    return { error: 'an SVG can run scripts in a browser, so the inbox keeps no SVG as an icon: give a PNG, JPEG, WebP or GIF picture instead' };
  }
  if (!ICON_TYPE[type]) {
    return { error: markup(b) ? 'that is a web page or markup, not a picture' : 'not a PNG, JPEG, WebP or GIF picture' };
  }
  if (b.length > MAX_ICON_BYTES) {
    return { error: `the picture is ${kb(b.length)}; an icon is at most ${kb(MAX_ICON_BYTES)}` };
  }
  return {
    type, bytes: b, path: ICON_FILES[type], ext: ICON_EXT[type],
  };
}

/** A response's body, or null when it is longer than `max`. */
async function bodyOf(res, max) {
  if (Number(res.headers.get('content-length')) > max) {
    await res.body?.cancel();
    return null;
  }
  const b = new Uint8Array(await res.arrayBuffer());
  return b.length > max ? null : b;
}

/**
 * The picture an icon is to be made from: `icon`, a domain (its favicon, from Google's service)
 * (`size`: the largest Google has up to it) or an https URL of an image; as `{ bytes, from }`
 * (`from`: what it is, for the log), or `{ error }`. Asked as a browser would ask (many sites
 * answer a bot's user agent with an error page), at most `MAX_FETCH_BYTES`.
 */
export async function fetchIcon(icon, { fetchImpl = fetch, size = 64 } = {}) {
  const given = String(icon || '').trim();
  const domain = given.replace(/^https?:\/\/(?=[^/]+\/?$)/i, '').replace(/\/$/, '').toLowerCase();
  let url;
  let from;
  if (DOMAIN.test(domain)) {
    url = googleFavicon(domain, size);
    from = `the favicon of ${domain}`;
  } else {
    try {
      url = new URL(given);
    } catch {
      return { error: 'give a domain (its favicon) or an https:// address of a picture' };
    }
    if (url.protocol !== 'https:') {
      return { error: 'only an https:// address of a picture' };
    }
    from = url.href.length > 200 ? `${url.origin}${url.pathname.slice(0, 120)}` : url.href;
  }
  try {
    const res = await fetchImpl(String(url), {
      redirect: 'follow',
      headers: { 'user-agent': UA, accept: 'image/avif,image/webp,image/png,image/*;q=0.8,*/*;q=0.5' },
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      // Google answers 404, with its globe, for a domain it knows no favicon of.
      return {
        error: DOMAIN.test(domain) && res.status === 404 ? `Google knows no favicon of ${domain}`
          : `${from} answered ${res.status}`,
      };
    }
    const bytes = await bodyOf(res, MAX_FETCH_BYTES);
    return bytes ? { bytes, from } : { error: `${from} is larger than ${kb(MAX_FETCH_BYTES)}` };
  } catch (e) {
    return { error: `${from} could not be fetched (${e.name === 'TimeoutError' ? 'no answer in time' : e.message})` };
  }
}

/** This Worker's https origin, or '' where it has none (`PUBLIC_ORIGIN`). */
const originOf = (env) => {
  const o = String(env.PUBLIC_ORIGIN || '').replace(/\/+$/, '');
  return /^https:\/\/[^/]+$/.test(o) ? o : '';
};

/**
 * The address the inbox shows a customer's icon file at, `<PUBLIC_ORIGIN>/api/org-icon/<slug>/<blob
 * hash>`: an https image URL as `orgs.icon` takes one (the hash makes a new picture a new URL),
 * or null without an https `PUBLIC_ORIGIN`.
 */
export function iconUrl(env, slug, hash) {
  const origin = originOf(env);
  return origin && SLUG.test(String(slug)) && BLOB.test(String(hash))
    ? `${origin}${PATH}${slug}/${hash}` : null;
}

/** Whether `icon` (an `orgs.icon`) is the knowledge base's icon of `slug` (`iconUrl`'s). */
export function isKbIcon(env, slug, icon) {
  const origin = originOf(env);
  return Boolean(origin) && String(icon || '').startsWith(`${origin}${PATH}${slug}/`);
}

/** How many times `syncOrgIcon` reads the head again while other writes of the icon move it. */
const SYNC_TRIES = 5;

/** The start of every address of a knowledge base's icon of `slug` (`iconUrl`'s). */
const prefixOf = (env, slug) => `${originOf(env)}${PATH}${slug}/`;

/**
 * ReadWas, before a write of the icon file (src/agent/kbwrite.js): the org the customer's
 * knowledge base `artifact` is of, and its `orgs.icon` then, `{ slug, was }`; null for no
 * customer's knowledge base. `syncOrgIcon` sets the icon over that one only, so an icon the admin
 * team sets meanwhile stays theirs.
 */
export async function orgIconBefore(env, artifact) {
  const row = env.DB && await env.DB.prepare(`SELECT k.slug, o.icon FROM knowledge_bases k
      LEFT JOIN orgs o ON o.slug = k.slug
    WHERE k.kind = 'org' AND k.repo = ?`).bind(artifact).first();
  return row ? { slug: row.slug, was: row.icon ?? null } : null;
}

/** ReadHead: the blob hash of the icon file at the head of `artifact` (`ICON_FILES`), or null. */
export async function headIcon(env, artifact) {
  const res = await listFiles(env, artifact, '');
  if (res.error) {
    throw new Error(res.error);
  }
  const file = (res.entries || []).find((e) => e.type !== 'tree' && isIcon(e.path));
  return file ? file.hash : null;
}

/**
 * Write: `orgs.icon` of `slug` from the icon file `hash` (`iconUrl`, a row made for an org that
 * has none) over no icon, the one there was before the write (`was`) or any of the knowledge
 * base's (an earlier write's); without a file, none, only where it is the knowledge base's. An
 * icon the admin team set since the write began is never replaced or cleared.
 */
export async function writeOrgIcon(env, slug, hash, was, at) {
  const prefix = prefixOf(env, slug);
  if (hash) {
    const icon = iconUrl(env, slug, hash);
    if (icon) {
      await env.DB.prepare(`INSERT INTO orgs (slug, type, icon, updated_at)
          VALUES (?1, 'customer', ?2, ?3)
        ON CONFLICT (slug) DO UPDATE SET icon = excluded.icon, updated_at = excluded.updated_at
        WHERE orgs.icon IS NULL OR orgs.icon IS ?4 OR SUBSTR(orgs.icon, 1, ?5) = ?6`)
        .bind(slug, icon, at, was, prefix.length, prefix).run();
    }
    return icon;
  }
  await env.DB.prepare(`UPDATE orgs SET icon = NULL, updated_at = ?1
    WHERE slug = ?2 AND SUBSTR(icon, 1, ?3) = ?4`).bind(at, slug, prefix.length, prefix).run();
  return null;
}

/**
 * Keeps `orgs.icon` with the customer's icon file once a write of it pushed
 * (src/agent/kbwrite.js, `before` its `orgIconBefore`): reads the file at the head (not the
 * write's own tree: another write of it may have pushed after it), writes the column from it,
 * and reads the head again, until it stayed (docs/models/OrgIcon.tla). The org's icon tells the
 * partner domains (src/partners.js), which are forgotten here. Resolves to the file's hash, or
 * null for none.
 */
export async function syncOrgIcon(env, artifact, before, at = new Date().toISOString()) {
  for (let i = 0; i < SYNC_TRIES; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const hash = await headIcon(env, artifact);
    // eslint-disable-next-line no-await-in-loop
    await writeOrgIcon(env, before.slug, hash, before.was, at);
    // eslint-disable-next-line no-await-in-loop
    if (await headIcon(env, artifact) === hash) {
      forgetPartnerDomains();
      console.log(JSON.stringify({
        route: 'kb', action: 'icon', org: before.slug, icon: hash ? 'set' : 'removed',
      }));
      return hash;
    }
  }
  forgetPartnerDomains();
  throw new Error(`the icon of ${artifact} kept changing while it was kept`);
}

/** A 404 for an icon that is not there, for a few minutes. */
const none = () => new Response(null, {
  status: 404, headers: { 'cache-control': `private, max-age=${NOT_FOUND_S}` },
});

/** The answer for a kept icon, `{ bytes, type }`, whose blob is `hash`: 304 for the browser's. */
function answer(icon, hash, request) {
  const headers = {
    ...SAFE,
    'content-type': icon.type,
    'cache-control': `private, max-age=${KEPT_S}, immutable`,
    etag: `"${hash}"`,
  };
  const asked = request && request.headers.get('if-none-match');
  if (asked && asked.split(/\s*,\s*/).some((t) => t.replace(/^W\//, '') === `"${hash}"`)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(icon.bytes, { headers });
}

/**
 * The picture `hash` (a blob) of knowledge base `repo`, as an icon: as what its bytes are and
 * only a PNG, JPEG, WebP or GIF one, else a 404 (an SVG, a page or a concept is no icon). A blob
 * never changes, so the browser keeps it a year and the data center's cache (the Cache API, by
 * `key`) too. `allowed`, asked before anything is read (the cache's copy too), says whether it
 * is an icon the inbox shows at all.
 */
export async function pictureResponse(env, repo, hash, {
  key, request = null, cache, waitUntil = null, allowed = null,
} = {}) {
  if (!repo || !BLOB.test(String(hash)) || !env.ARTIFACTS) {
    return none();
  }
  // Asked first, the cache's copy too: an icon taken away is none at once, in every data center.
  if (allowed && !await allowed().catch(() => false)) {
    return none();
  }
  const store = cache === undefined ? (typeof caches !== 'undefined' && caches.default) || null : cache;
  const hit = store && await store.match(key).catch(() => null);
  if (hit) {
    return answer({
      bytes: new Uint8Array(await hit.arrayBuffer()), type: hit.headers.get('content-type'),
    }, hash, request);
  }
  const bytes = await readBlobBytes(env, repo, hash).catch(() => null);
  const type = bytes && ICON_TYPE[sniff(bytes)];
  if (!type || bytes.length > MAX_ICON_BYTES) {
    return none();
  }
  if (store) {
    const kept = store.put(key, new Response(bytes, {
      headers: { 'content-type': type, 'cache-control': `max-age=${KEPT_S}` },
    })).catch(() => {});
    if (waitUntil) {
      waitUntil(kept);
    } else {
      await kept;
    }
  }
  return answer({ bytes, type }, hash, request);
}

/**
 * GET /api/org-icon/<slug>/<hash>: the picture `hash` (a blob) of the customer's knowledge base,
 * for anyone signed in to the inbox (it is the customer's icon, which every page shows), as
 * `pictureResponse` answers it.
 */
export async function orgIconResponse(env, slug, hash, opts = {}) {
  const repo = SLUG.test(String(slug)) && BLOB.test(String(hash)) ? repoName('org', slug) : null;
  return pictureResponse(env, repo, hash, {
    ...opts, key: `https://opspile.cache/org-icon/v1/${repo}/${hash}`,
  });
}

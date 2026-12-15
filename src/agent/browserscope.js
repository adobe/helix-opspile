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

/**
 * The scope of a browser request (src/browserrequests.js) as native slicc reads a lease's
 * (`rule`, `rules`, `canList` and `duration` of @ai-ecoverse/wasi-slicc's browser-lease.mjs): up
 * to eight sites (each an https origin or an exact URL), the scopes (`read`, always, and any of
 * `interact`, `eval` and `storage`), and a duration. The person who connects their browser sees
 * all of it on the request's card: that is the ceiling. A lease fits a request when every site
 * and scope of it is the request's, for as long or less (`leaseFits`); native may grant less of
 * it, and the host admits only an op of a scope both the request and the grant have (`opFits`),
 * and only an expansion within the request (`expandFits`).
 */

/** The longest a request may ask for. Native allows a day; a page read needs minutes. */
export const MAX_TTL = 60 * 60;

/** The most sites a request, or a lease, may have (native's limit). */
export const MAX_SITES = 8;

/** The scopes, in the order native lists them. `read` is always granted. */
export const CAPS = ['read', 'interact', 'eval', 'storage'];

/** The scope of each facade op that acts on the lease's tab (browser-lease.mjs's `OPS`). */
export const OPS = new Map([
  ...['goto', 'snapshot', 'back', 'forward', 'reload'].map((op) => [op, 'read']),
  ...['click', 'dblclick', 'hover', 'check', 'uncheck', 'fill', 'type', 'press', 'select', 'scroll']
    .map((op) => [op, 'interact']),
  ['eval', 'eval'],
  ['cookies', 'storage'],
  ['storage', 'storage'],
]);

/** The facade ops of no scope: starting a lease, pairing, its status and stopping it. */
export const CONTROL = new Set(['start', 'pair', 'status', 'stop']);

/** The kinds of a lease's site: native's console may widen an exact URL to a path or origin. */
const KINDS = new Set(['origin', 'exact', 'path-prefix']);

/** `{ kind: 'origin' | 'exact', url }` of `raw`, or `{ error }`. */
export function scopeOf(raw) {
  const s = String(raw || '').trim();
  const bad = { error: 'give each site in `allow` as an https origin (https://example.com) or an exact https URL, without credentials' };
  if (!s.startsWith('https://') || new TextEncoder().encode(s).length > 2048
    || /[\s\\*\p{Cc}]/u.test(s) || s.includes('@')) {
    return bad;
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return bad;
  }
  if (u.username || u.password || (u.origin !== s && u.href !== s)) {
    return bad;
  }
  return { kind: u.origin === s ? 'origin' : 'exact', url: s };
}

/** `{ sites }` (each `{ kind, url }`) of a site or of 1 to MAX_SITES of them, or `{ error }`. */
export function sitesOf(raw) {
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length || list.length > MAX_SITES) {
    return { error: `give \`allow\` as 1 to ${MAX_SITES} sites` };
  }
  const sites = [];
  for (const one of list) {
    const site = typeof one === 'string' ? scopeOf(one) : scopeOf('');
    if (site.error) {
      return site;
    }
    if (sites.some((x) => x.url === site.url)) {
      return { error: `give each site in \`allow\` once (${site.url} twice)` };
    }
    sites.push(site);
  }
  return { sites };
}

/** `{ can }` of `raw` (a scope or a list of them), in CAPS's order, with read; or `{ error }`. */
export function canOf(raw) {
  const list = raw === undefined || raw === null ? [] : [raw].flat();
  if (!list.every((c) => typeof c === 'string' && CAPS.includes(c))) {
    return { error: `give \`can\` as scopes among ${CAPS.join(', ')}` };
  }
  return { can: CAPS.filter((c) => c === 'read' || list.includes(c)) };
}

/** Seconds of `raw` (10m, 90s, 1h), or `{ error }`. */
export function ttlOf(raw) {
  const m = /^([1-9]\d{0,4})(s|m|h)$/.exec(String(raw || '').trim());
  const n = m ? Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2]] : 0;
  if (!n || n > MAX_TTL) {
    return { error: `give \`for\` as a duration of at most ${MAX_TTL / 60} minutes (5m, 90s, 1h)` };
  }
  return { seconds: n };
}

/** The sites of request `r` as `{ kind, url }`: `sites`, or `allow` alone (before 0159). */
export function requestSites(r) {
  const list = Array.isArray(r?.sites) && r.sites.length ? r.sites : [r?.allow];
  return list.map(scopeOf).filter((site) => !site.error);
}

/** The scopes request `r` asks for, in CAPS's order: `can`, or read alone (before 0159). */
export function requestCan(r) {
  return CAPS.filter((c) => c === 'read' || (Array.isArray(r?.can) && r.can.includes(c)));
}

/** What the requester's job view `job` holds: its `can`, or read alone where that is unknown. */
export function grantedCan(job) {
  return Array.isArray(job?.can) ? CAPS.filter((c) => job.can.includes(c)) : ['read'];
}

/** Whether a lease's site `scope` (`{ kind, url }`) is within site `site` of a request. */
function within(site, scope) {
  if (!scope || !KINDS.has(scope.kind) || typeof scope.url !== 'string') {
    return false;
  }
  if (site.kind === 'exact') {
    return scope.kind === 'exact' && scope.url === site.url;
  }
  try {
    return new URL(scope.url).origin === site.url;
  } catch {
    return false;
  }
}

/**
 * Whether a lease's site `scope` (`{ kind, url }`) for `ttl` seconds fits request `r` (`sites`
 * or `allow`, `ttl_seconds`): within one of its sites, an exact URL only itself, an origin any
 * page of it.
 */
export function fits(r, scope, ttl) {
  return !!r && ttl > 0 && ttl <= r.ttl_seconds && requestSites(r).some((s) => within(s, scope));
}

/**
 * Whether the requester's job view `job` (`scopes`, or an older requester's `scope` alone,
 * `can`, `ttlSeconds`) fits request `r`: every site fits it, and every scope is one it asked
 * for (`can` from 1.89.0 on, read first; none, from an older requester, is read alone).
 */
export function leaseFits(r, job) {
  if (!r || !job) {
    return false;
  }
  const sites = Array.isArray(job.scopes) ? job.scopes : [job.scope];
  const can = job.can === undefined ? ['read'] : job.can;
  const asked = requestCan(r);
  return sites.length > 0 && Array.isArray(can) && can[0] === 'read'
    && can.every((c) => asked.includes(c))
    && sites.every((scope) => fits(r, scope, job.ttlSeconds));
}

/**
 * Whether facade op `op` acts with a scope both request `r` asked for and `job` (the
 * requester's view) holds now. Not an op of no scope, nor one added later.
 */
export function opFits(op, r, job) {
  const scope = OPS.get(op);
  return !!scope && requestCan(r).includes(scope) && grantedCan(job).includes(scope);
}

/**
 * Whether `args` of `slicc lease expand` (the facade's `{ allow?, can? }`) asks for nothing
 * beyond request `r`: each site within one of its sites, each scope one it asked for. More than
 * that needs a new request.
 */
export function expandFits(r, args) {
  if (!r || !args || typeof args !== 'object' || Array.isArray(args)
    || Object.keys(args).some((k) => k !== 'allow' && k !== 'can')
    || (args.allow === undefined && args.can === undefined)) {
    return false;
  }
  const sites = args.allow === undefined ? { sites: [] } : sitesOf(args.allow);
  const scopes = canOf(args.can);
  const asked = requestCan(r);
  const mine = requestSites(r);
  return !sites.error && !scopes.error && scopes.can.every((c) => asked.includes(c))
    && sites.sites.every((scope) => mine.some((s) => within(s, scope)));
}

/** `10 min`, `90 s`, `1 h`. */
export function spoken(seconds) {
  if (seconds % 3600 === 0) {
    return `${seconds / 3600} h`;
  }
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
}

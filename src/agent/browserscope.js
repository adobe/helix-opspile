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
 * (`rule` and `duration` of @ai-ecoverse/wasi-slicc's browser-lease.mjs): an https origin or an
 * exact URL, and a duration. A lease fits a request when it is the same or narrower.
 *
 * A request is read-only, as its card says. Since wasi-slicc 1.89.0 a lease may also have up to
 * eight sites (`--allow`, each), scopes beyond reading (`--can interact`, `eval`, `storage`),
 * and more asked for on the way (`slicc lease expand`): a lease fits only when every site does
 * and it reads alone (`leaseFits`), and the host admits only the ops of reading (`READS`).
 */

/** The longest a request may ask for. Native allows a day; a page read needs minutes. */
export const MAX_TTL = 60 * 60;

/**
 * The facade ops a lease of a read-only request may run (browser-lease.mjs's gate): starting,
 * pairing, its status and stopping it, and the `read` scope's goto, snapshot, back, forward and
 * reload. Not `expand`, nor the ops of `interact`, `eval` or `storage`, nor an op added later.
 */
export const READS = new Set(['start', 'pair', 'status', 'stop', 'goto', 'snapshot', 'back',
  'forward', 'reload']);

/** `{ kind: 'origin' | 'exact', url }` of `raw`, or `{ error }`. */
export function scopeOf(raw) {
  const s = String(raw || '').trim();
  const bad = { error: 'give `allow` as an https origin (https://example.com) or an exact https URL, without credentials' };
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

/** Seconds of `raw` (10m, 90s, 1h), or `{ error }`. */
export function ttlOf(raw) {
  const m = /^([1-9]\d{0,4})(s|m|h)$/.exec(String(raw || '').trim());
  const n = m ? Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2]] : 0;
  if (!n || n > MAX_TTL) {
    return { error: `give \`for\` as a duration of at most ${MAX_TTL / 60} minutes (5m, 90s, 1h)` };
  }
  return { seconds: n };
}

/**
 * Whether a lease of `scope` (`{ kind, url }`) for `ttl` seconds fits request `r` (`scope_kind`,
 * `allow`, `ttl_seconds`): an exact URL only itself; an origin any page of it.
 */
export function fits(r, scope, ttl) {
  if (!r || !scope || !(ttl > 0) || ttl > r.ttl_seconds) {
    return false;
  }
  if (r.scope_kind === 'exact') {
    return scope.kind === 'exact' && scope.url === r.allow;
  }
  try {
    return new URL(scope.url).origin === r.allow;
  } catch {
    return false;
  }
}

/**
 * Whether the requester's job view `job` (`scopes`, or an older requester's `scope` alone,
 * `can`, `ttlSeconds`) fits request `r`: every site fits it, and it reads only (`can` is
 * `['read']`, or none from a requester before 1.89.0).
 */
export function leaseFits(r, job) {
  const sites = job && (Array.isArray(job.scopes) ? job.scopes : [job.scope]);
  const reads = job && (job.can === undefined
    || (Array.isArray(job.can) && job.can.length === 1 && job.can[0] === 'read'));
  return !!sites?.length && reads && sites.every((scope) => fits(r, scope, job.ttlSeconds));
}

/** `10 min`, `90 s`, `1 h`. */
export function spoken(seconds) {
  if (seconds % 3600 === 0) {
    return `${seconds / 3600} h`;
  }
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
}

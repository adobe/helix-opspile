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

import { feedDefinition, pollFeed } from './signalkinds.js';
import { parseScope } from './signals.js';

export const GRACE_MS = 24 * 3600 * 1000;
export const MAX_MONITORS = 20;
const PROBES = 4;

// One scan at a time. A later holder fences off a slow probe even after the lease expires.
const HELD = 'EXISTS (SELECT 1 FROM monitor_run WHERE holder = ?1)';

/** Read local intent only from complete, successful snapshots. A retired scope has no monitors;
 * one whose snapshot is missing or unreadable is unknown, not empty. */
async function desired(env) {
  const { results } = await env.DB.prepare(`SELECT k.kind || ':' || k.slug AS scope,
      i.head, i.problem, i.refs FROM kb_signal_scopes k LEFT JOIN kb_signal_index i ON i.repo = k.repo
    WHERE i.head IS NULL OR i.problem IS NOT NULL OR i.refs != '[]'`)
    .all();
  const unknown = new Set();
  const wanted = new Map();
  for (const row of results) {
    if (row.head == null || row.problem) {
      unknown.add(row.scope);
    }
    // A last-known monitor in an unhealthy scope still makes ownership ambiguous elsewhere.
    if (row.head != null && parseScope(row.scope)) {
      for (const {
        kind, url, path, monitor,
      } of JSON.parse(row.refs)) {
        if (monitor === true) {
          const key = JSON.stringify([row.scope, kind, url]);
          if (!wanted.has(key)) {
            wanted.set(key, {
              scope: row.scope, kind, url, paths: [],
            });
          }
          wanted.get(key).paths.push(path);
        }
      }
    }
  }
  return { wanted, unknown };
}

/** The scan owns only kb_paths, retirement and the grace clock. Never flip a manager's switch. */
async function refresh(env, holder, source, want, now) {
  const paths = JSON.stringify(want ? want.paths.sort() : []);
  const missing = want ? null : source.kb_missing_since || now.toISOString();
  const retired = missing && Date.parse(missing) + GRACE_MS <= now.getTime() ? 1 : 0;
  if (source.kb_paths === paths && source.kb_missing_since === missing
    && source.kb_retired === retired) {
    return 0;
  }
  const r = await env.SIGNALS.prepare(`UPDATE sources SET kb_paths = ?2, kb_missing_since = ?3,
      kb_retired = ?4 WHERE id = ?5 AND kb_paths IS NOT NULL AND ${HELD}
      AND (kb_retired = 0 OR ?4 = 1 OR (SELECT COUNT(*) FROM sources
        WHERE scope = ?6 AND kb_paths IS NOT NULL AND kb_retired = 0) < ?7)`)
    .bind(holder, paths, missing, retired, source.id, source.scope, MAX_MONITORS).run();
  return r.meta.changes;
}

/** Validate first. The INSERT rechecks ownership, URL and budget against concurrent changes.
 * No automatic promotion of a scoped feed into another scope (including the global one). */
async function activate(env, holder, candidate, now, memo) {
  const {
    scope, kind, url, paths,
  } = candidate;
  const feed = feedDefinition(candidate);
  if (feed.error || feed.url !== url || new URL(url).search) {
    return 'invalid';
  }
  try {
    const probe = await pollFeed(feed, memo);
    if (!Array.isArray(probe.items)) {
      return 'invalid';
    }
  } catch {
    return 'invalid';
  }
  // A KB edit during the HTTP request must not turn a stale probe into a subscription.
  const { results } = await env.DB.prepare(`SELECT k.kind || ':' || k.slug AS scope,
      r.value ->> 'kind' AS kind, r.value ->> 'path' AS path, i.problem
    FROM kb_signal_scopes k JOIN kb_signal_index i ON i.repo = k.repo, json_each(i.refs) r
    WHERE r.value ->> 'url' = ? AND r.value ->> 'monitor' = 1`).bind(url).all();
  if (!results.length || results.some((r) => r.problem || r.scope !== scope || r.kind !== kind)
    || JSON.stringify(results.map((r) => r.path).sort()) !== JSON.stringify(paths.sort())) {
    return 'skipped';
  }
  const res = await env.SIGNALS.prepare(`INSERT INTO sources
      (id, scope, kind, url, name, created_by, created_at, updated_at, kb_paths)
    SELECT ?2, ?3, ?4, ?5, ?6, 'knowledge base', ?7, ?7, ?8
    WHERE ${HELD} AND NOT EXISTS (SELECT 1 FROM sources WHERE url = ?5)
      AND (SELECT COUNT(*) FROM sources WHERE scope = ?3 AND kb_paths IS NOT NULL AND kb_retired = 0) < ?9
    ON CONFLICT DO NOTHING`).bind(
    holder,
    `sig_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
    scope,
    kind,
    url,
    new URL(url).hostname,
    now.toISOString(),
    JSON.stringify(paths.sort()),
    MAX_MONITORS,
  ).run();
  return res.meta.changes ? 'created' : 'skipped';
}

/** Cron, after discovery. All configured sources remain owned by their original managers.
 * A failed probe is retried on a later pass. Rotate the bounded probes past persistent failures. */
export async function reconcileMonitors(env, now = new Date()) {
  if (!env.SIGNALS || !env.DB || !env.ARTIFACTS) {
    return { skipped: true };
  }
  const db = env.SIGNALS;
  const holder = crypto.randomUUID();
  const run = await db.prepare(`UPDATE monitor_run SET holder = ?, until_at = ?
    WHERE until_at IS NULL OR until_at < ? RETURNING position`)
    .bind(holder, new Date(now.getTime() + 300000).toISOString(), now.toISOString()).first();
  if (!run) {
    return { busy: true };
  }
  try {
    const { wanted, unknown } = await desired(env);
    const { results } = await db.prepare(`SELECT id, scope, kind, url, kb_paths, kb_missing_since,
      kb_retired FROM sources WHERE url IS NOT NULL`).all();
    const taken = new Set(results.map((x) => x.url));
    const full = new Map();
    for (const s of results.filter((x) => x.kb_paths != null && !x.kb_retired)) {
      full.set(s.scope, (full.get(s.scope) || 0) + 1);
    }
    const counts = {
      created: 0, updated: 0, invalid: 0, skipped: 0,
    };
    for (const source of results) {
      if (source.kb_paths != null && !unknown.has(source.scope)) {
        const want = wanted.get(JSON.stringify([source.scope, source.kind, source.url]));
        // eslint-disable-next-line no-await-in-loop
        counts.updated += await refresh(env, holder, source, want, now);
      }
    }
    // Different scopes requesting the same new URL have no unambiguous owner. Do not pick one.
    const candidates = new Map();
    for (const f of wanted.values()) {
      if (!taken.has(f.url)) {
        candidates.set(f.url, candidates.has(f.url) ? null : f);
      }
    }
    const pending = [...candidates].filter(([, f]) => f && !unknown.has(f.scope))
      .sort(([a], [b]) => a.localeCompare(b));
    const start = run.position % (pending.length || 1);
    const memo = new Map();
    for (const [, f] of [...pending.slice(start), ...pending.slice(0, start)].slice(0, PROBES)) {
      if ((full.get(f.scope) || 0) < MAX_MONITORS) {
        // eslint-disable-next-line no-await-in-loop
        const result = await activate(env, holder, f, now, memo);
        counts[result] += 1;
        if (result === 'created') {
          full.set(f.scope, (full.get(f.scope) || 0) + 1);
        }
      }
    }
    return counts;
  } finally {
    await db.prepare(`UPDATE monitor_run SET holder = NULL, until_at = NULL, position = position + ?
      WHERE holder = ?`).bind(PROBES, holder).run();
  }
}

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

import { catalogId, resolveTech, techMoves } from './catalog.js';
import { CONFIRMED, TOPIC_ROWS, UNCOUNTED_TOPICS } from './areas.js';
import { orgStacksOf } from './orgstacks.js';
import { feedUrl } from './signalkinds.js';
import { ADMIN_TEAM } from './roles.js';

// Never include the evidence in the answer. In particular, another customer's site and the
// contents of a stack drawing do not belong in a hunch or an agent's signal query.
const REASONS = ['', 'customer site', 'customer stack', 'product area', 'thread product', 'thread site'];
const key = (kind, url) => `${kind}:${url}`;
const productOf = (tech, moves) => String(resolveTech(tech, moves)).split('/').slice(0, 2).join('/');

function siteNames(field, value) {
  const v = value.trim().toLowerCase();
  if (field === 'site') {
    return [v, v.split('/').pop()];
  }
  try {
    return [new URL(v).hostname];
  } catch {
    return [];
  }
}

/** Only the actual threads in the target or the visible, shown members of a hunch. Never cross
 * an individual channel boundary, even when a cached target predates the audience change. */
async function contexts(env, threads, target) {
  if (!threads.length) {
    return target?.org && !target.individual ? [{ org: target.org, team: target.team }] : [];
  }
  const { results } = await env.DB.prepare(`SELECT t.thread, t.org, t.team, t.root_at, t.last_at,
      (SELECT json_group_array(tech) FROM thread_tech WHERE thread = t.thread) AS tech,
      (SELECT json_group_array(area) FROM thread_areas WHERE thread = t.thread
        AND area NOT IN (${UNCOUNTED_TOPICS})) AS areas,
      (SELECT json_group_array(json_array(field, value)) FROM facts WHERE thread = t.thread
        AND field IN ('site', 'url', 'affected_url')) AS sites
    FROM threads t LEFT JOIN channel_audiences a ON a.source = t.source AND a.tenant = t.tenant
      AND a.channel_id = t.channel_id
    WHERE t.thread IN (SELECT value FROM json_each(?)) AND t.kind = 'channel'
      AND COALESCE(a.audience, 'shared') != 'individual'`).bind(JSON.stringify(threads)).all();
  return results.filter((r) => {
    if (target?.key) {
      return r.org === target.org && r.team === target.team;
    }
    if (target?.org) {
      return r.org === target.org;
    }
    return !target?.team || r.team === target.team;
  });
}

/** A reference has to belong to the context, not merely point to a visible URL. */
function strength(ref, context) {
  const {
    team, org, tech, stack, areas, sites, thread,
  } = context;
  if (ref.scope !== `team:${ADMIN_TEAM}` && ref.scope !== `team:${team}` && ref.scope !== `org:${org}`) {
    return 0;
  }
  const product = catalogId(ref.path);
  if (product) {
    if (tech.has(product)) {
      return 4;
    }
    return stack.has(product) ? 2 : 0;
  }
  const id = ref.path.slice(ref.path.indexOf('/') + 1, -3);
  if (ref.path.startsWith('product-areas/')) {
    // A missing mapping uses the legacy path. An explicit but inactive one must not.
    const paths = ref.topics == null ? [id] : JSON.parse(ref.topics);
    return paths.some((p) => areas.some((a) => a === p || a.startsWith(`${p}/`))) ? 3 : 0;
  }
  if (ref.path.startsWith('sites/') && ref.scope === `org:${org}`) {
    const names = [id, ref.title, ...(ref.aliases || '').split(',')];
    if (names.some((name) => name && sites.has(name.trim().toLowerCase()))) {
      return 5;
    }
    return thread ? 0 : 1;
  }
  return 0;
}

/** Positive matches by visible source ID. No grants, no writes, no calls to feed endpoints.
 * `threads` is already narrowed by canSee for a hunch. An agent supplies its own target instead.
 * Missing ranking data leaves time order intact; a read failure is not cached as no match. */
export async function signalRelevance(env, { scopes = null, threads = [], target = null } = {}) {
  if (!env.DB || !env.SIGNALS || target?.individual) {
    return new Map();
  }
  const own = target?.threads?.length ? target.threads : [target?.key];
  const keys = target?.key ? own : threads;
  const rows = await contexts(env, keys, target);
  if (!rows.length) {
    return new Map();
  }
  const visible = new Set(scopes || []);
  const permitted = (scope) => !scopes || visible.has(scope);
  const allowed = new Set([`team:${ADMIN_TEAM}`]);
  for (const r of rows) {
    if (r.team) {
      allowed.add(`team:${r.team}`);
    }
    if (r.org) {
      allowed.add(`org:${r.org}`);
    }
  }
  const orgs = rows.map((r) => r.org).filter((org) => org && permitted(`org:${org}`));
  const [moves, stacks, refs, sources] = await Promise.all([
    techMoves(env),
    orgStacksOf(env, orgs),
    env.DB.prepare(`SELECT r.scope, r.path, r.kind, r.url, c.title, c.aliases,
        CASE WHEN r.topics IS NOT NULL THEN (SELECT json_group_array(value) FROM json_each(r.topics)
          WHERE value IN (SELECT id FROM (${TOPIC_ROWS}) WHERE enabled AND status = '${CONFIRMED}'))
        END AS topics
      FROM kb_signal_refs r LEFT JOIN kb_concepts c ON c.repo = r.repo AND c.path = r.path
      WHERE r.scope IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify([...allowed].filter(permitted))).all(),
    env.SIGNALS.prepare(`SELECT id, kind, url FROM sources WHERE url IS NOT NULL
      AND (?1 IS NULL OR scope IN (SELECT value FROM json_each(?1)))`)
      .bind(scopes ? JSON.stringify(scopes) : null).all(),
  ]);
  const best = new Map();
  for (const r of rows) {
    const parts = Object.hasOwn(stacks, r.org) ? stacks[r.org] : [];
    const context = {
      ...r,
      tech: new Set(JSON.parse(r.tech || '[]').map((t) => productOf(t, moves))),
      areas: JSON.parse(r.areas || '[]'),
      sites: new Set(JSON.parse(r.sites || '[]').flatMap(([field, v]) => siteNames(field, v))),
      stack: new Set(parts.filter((x) => x.tech).map((x) => productOf(x.tech, moves))),
    };
    // Only matching evidence supplies a window. Don't fill gaps between separate threads.
    const window = r.root_at && [r.root_at, r.last_at || r.root_at];
    for (const ref of refs.results) {
      const id = key(ref.kind, ref.url);
      const score = strength(ref, context);
      if (score > (best.get(id)?.score || 0)) {
        best.set(id, { score, why: REASONS[score], windows: [] });
      }
      const match = best.get(id);
      if (window && score === match?.score && match.windows.at(-1) !== window) {
        match.windows.push(window);
      }
    }
  }
  const matches = new Map();
  for (const source of sources.results) {
    const match = best.get(key(source.kind, feedUrl(source.url)));
    if (match) {
      matches.set(source.id, match);
    }
  }
  return matches;
}

// Mirror recentSignals' SQL. A post without an end isn't an ongoing incident.
function timely(s, match, now) {
  if (!match || !s.start || s.start > now) {
    return false;
  }
  const end = s.ends_at || (s.kind === 'post' ? s.start : now);
  return end >= now || (s.kind === 'post' && Date.parse(now) - Date.parse(s.start) <= 86400000)
    || match.windows.some(([start, last]) => end >= start && s.start <= last);
}

/** A hunch's time-ordered candidates after visibility checks. Use stable ties. Do not rank the
 * episodes of alert hunches: those are themselves the members of the hunch. */
export async function rankHunchSignals(env, signals, threads, scopes, target, entry) {
  if (!signals.length || !threads.length || !signals.some((s) => s.source_kind !== 'channel')) {
    return signals.slice(0, 10);
  }
  // A thread agent can use its own target only when it is a visible, shown member. A KB
  // conversation instead uses visible members within its scopes, never another org's stack.
  if (target?.key && ![target.key, ...(target.threads || [])].some((t) => threads.includes(t))) {
    return signals.slice(0, 10);
  }
  const member = entry?.keys.find((k) => threads.includes(k));
  if (entry && !member) {
    return signals.slice(0, 10);
  }
  const matches = entry?.matches.get(member) || await signalRelevance(env, {
    scopes, threads: member ? [member] : threads, target,
  }).catch(() => new Map());
  entry?.matches.set(member, matches);
  const now = new Date().toISOString();
  return signals.map((s) => {
    const match = matches.get(s.source);
    return timely(s, match, now) ? { signal: { ...s, why: match.why }, score: match.score }
      : { signal: s, score: 0 };
  }).sort((a, b) => b.score - a.score).slice(0, 10).map((r) => r.signal);
}

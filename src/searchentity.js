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

import { PUBLIC_NOW } from './follows.js';
import { ABOUT_MIN } from './threadlinks.js';
import { MAX_RESULTS, ofTeams, snippet } from './search.js';

/**
 * A search for one of the search box's names (src/searchnames.js, ui/searchnames.js), picked
 * where it suggests them: the threads of a customer, a channel or a person in the inboxes of
 * `teams`, latest first, from D1's indexes alone (`threads_org`, `threads_channel`,
 * `messages_person`, `messages_author`): no vectors, no full text, no `LIKE` over every thread.
 * The inbox shapes them as a search's (api.js `searchInbox`, `in=`).
 */

const DEFAULT_RESULTS = 30;

/**
 * `in=` as a name: `org:<slug>`, `channel:<source>:<tenant>:<channel id>`, `person:<people.id>`
 * or `account:<messages.author_key>`; null for anything else.
 */
export function parseEntity(value) {
  const s = String(value || '').trim();
  const at = s.indexOf(':');
  const kind = s.slice(0, at);
  const id = s.slice(at + 1);
  if (at < 1 || !id || id.length > 300) {
    return null;
  }
  if (kind === 'org') {
    return { kind, id };
  }
  if (kind === 'channel') {
    const [source, tenant, ...rest] = id.split(':');
    const channel = rest.join(':');
    return source && tenant && channel ? {
      kind, id, source, tenant, channel,
    } : null;
  }
  if (kind === 'person') {
    return /^[1-9]\d{0,15}$/.test(id) ? { kind, id: Number(id) } : null;
  }
  if (kind === 'account') {
    return id.split(':').length >= 3 ? { kind, id } : null;
  }
  return null;
}

/** The SQL of `entity`'s threads in the teams' inboxes, latest first, and its parameters. */
function entityQueries(entity, rows) {
  const scope = `t.kind != 'ignore' AND ${ofTeams('t')}`;
  const cols = 't.thread, COALESCE(t.logical_thread, t.thread) AS g, COALESCE(t.last_at, t.any_at) AS at';
  if (entity.kind === 'org') {
    return [
      // Its own threads, in threads_org's order.
      [`SELECT ${cols} FROM threads t WHERE t.org = ?2 AND ${scope}
        ORDER BY t.last_at DESC LIMIT ?3`, entity.id, rows],
      // And those about it: a partner's (src/threadlinks.js `aboutThreads`), a public channel's.
      [`SELECT ${cols} FROM thread_orgs x JOIN threads t ON t.thread = x.thread
        WHERE x.org = ?2 AND x.dismissed_at IS NULL AND x.p >= ?4
          AND (x.role = 'about' OR (x.role = 'customer' AND ${PUBLIC_NOW('x')})) AND ${scope}
        ORDER BY t.last_at DESC LIMIT ?3`, entity.id, rows, ABOUT_MIN],
    ];
  }
  if (entity.kind === 'channel') {
    return [[`SELECT ${cols} FROM threads t
      WHERE t.channel_id = ?2 AND t.source = ?4 AND t.tenant = ?5 AND ${scope}
      ORDER BY t.last_at DESC LIMIT ?3`, entity.channel, rows, entity.source, entity.tenant]];
  }
  // A person's or an account's: the threads they posted in, at their latest message there.
  const who = entity.kind === 'person' ? 'm.person = ?2' : 'm.author_key = ?2';
  return [[`SELECT t.thread, COALESCE(t.logical_thread, t.thread) AS g, MAX(m.at) AS at,
      m.id AS said_id, m.preview AS said_text
    FROM messages m JOIN threads t ON t.thread = m.thread
    WHERE ${who} AND m.deleted = 0 AND ${scope}
    GROUP BY t.thread ORDER BY at DESC LIMIT ?3`, entity.id, rows]];
}

/**
 * The entries of the inboxes of `teams` with `entity` (`parseEntity`), latest first, at most
 * `limit` * 2 of them (the viewer may not see them all), as src/search.js `find` has them:
 * `{ q: '', words: [], hits }`, each hit `{ thread, score, matched: [kind], said? }`, `said` the
 * person's latest message in it, `{ thread, id, at, text }`.
 */
export async function findEntity(env, teams, entity, { limit = DEFAULT_RESULTS } = {}) {
  const n = Math.max(1, Math.min(MAX_RESULTS, Number(limit) || DEFAULT_RESULTS));
  const none = { q: '', words: [], hits: [] };
  const list = [].concat(teams);
  if (!entity || !list.length) {
    return none;
  }
  const found = await Promise.all(entityQueries(entity, n * 4).map(([sql, ...binds]) => env.DB
    .prepare(sql).bind(JSON.stringify(list), ...binds).all().then((r) => r.results || [])));
  const rows = found.flat().sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.g)) {
      by.set(r.g, {
        thread: r.g,
        matched: [entity.kind],
        ...(r.said_id ? {
          said: {
            thread: r.thread, id: r.said_id, at: r.at, text: r.said_text || '',
          },
        } : {}),
      });
    }
  }
  const hits = [...by.values()].slice(0, n * 2);
  // Latest first: the score says so, as a search's says how well each matched.
  const score = (i) => Math.round((1 - i / (hits.length + 1)) * 1000) / 1000;
  return { ...none, hits: hits.map((h, i) => ({ ...h, score: score(i) })) };
}

/**
 * Hits as the API sends them, as src/search.js `withSnippets` does: `{ thread, score, matched,
 * snippet? }`, the snippet a person's latest message in the thread, from D1 (`messages.preview`).
 */
export function entityHits(hits) {
  return hits.map((h) => ({
    thread: h.thread,
    score: h.score,
    matched: h.matched,
    ...(h.said && h.said.text ? {
      snippet: {
        message: `${h.said.thread}|${h.said.id}`,
        author: null,
        at: h.said.at,
        text: snippet(h.said.text),
      },
    } : {}),
  }));
}

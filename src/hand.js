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

/*
 * Needs a hand (docs/ARCHITECTURE.md, "Needs a hand"): the conversations in what the viewer
 * follows that wait on us and that they could help with. The server picks loose candidates; the
 * browser applies the overdue threshold (WAIT_US, weekends). GET /api/inbox?view=hand answers
 * `handView`, POST and DELETE /api/hand/dismiss are `dismissHand` and `undoHand`. Nothing here
 * is stored but the dismissals (`hand_dismissals`, migration 0142): the rest is read.
 */

import { entryOf } from './drafts.js';
import { IN_HAND, STAFF_COUNTED } from './experts.js';
import { PUBLIC_NOW, followedByPerson } from './follows.js';
import { underTopic, UNCOUNTED_TOPICS } from './areas.js';
import { followState } from './following.js';
import { json } from './http.js';
import { connections, sendPath, slackAccounts } from './post.js';
import {
  isResolved, mergeFacts, resolution, resolutionFacts, signalFacts,
} from './resolve.js';
import { inPersonalInbox, mayPost, mayWork } from './shares.js';
import { tenantOfKey } from './slackapps.js';
import { waitingOn } from './threads.js';

/** The list reaches back this many days from the entry's last activity. */
export const HAND_DAYS = 14;

/** At most this many entries (no paging in v1). */
export const HAND_MAX = 100;

/** Candidates read per round: what the personal inbox reads for a list of entries at most. */
const CHUNK = 100;

/** How many candidate entries are read in all, so that what the filters drop does not end it. */
const CANDIDATES = 300;

const DAY = 24 * 60 * 60 * 1000;

/**
 * SQL, `?1` a person: thread row `alias`'s entry was not dismissed by them: neither by the
 * entry's key nor by a member's (the same expansion as `inEntries`, src/follows.js).
 */
const notDismissed = (alias) => `NOT EXISTS (SELECT 1 FROM hand_dismissals d WHERE d.person = ?1
    AND (d.thread = COALESCE(${alias}.logical_thread, ${alias}.thread)
      OR d.thread IN (SELECT y.thread FROM threads y
        WHERE y.logical_thread = COALESCE(${alias}.logical_thread, ${alias}.thread))))`;

/**
 * The keys of the entries that are loose candidates for `person`, latest first: in their personal
 * inbox and one of their follows matches (a channel they only sit in is not enough), a
 * conversation people can post in (not Discord), not imported, active since `since`, not
 * dismissed. Each member is asked on its own: a member matches for what its entry follows.
 */
async function candidates(env, person, since) {
  const { results } = await env.DB.prepare(`SELECT COALESCE(t.logical_thread, t.thread) AS g,
      MAX(COALESCE(t.last_at, t.any_at)) AS latest
    FROM threads t
    WHERE t.kind NOT IN ('alert', 'ignore') AND t.imported = 0 AND t.source != 'discord'
      AND COALESCE(t.last_at, t.any_at) >= ?2
      AND ${inPersonalInbox('t', '?1')} AND ${followedByPerson('t', '?1')}
      AND ${notDismissed('t')}
    GROUP BY g ORDER BY latest DESC, g DESC LIMIT ?3`).bind(person, since, CANDIDATES).all();
  return (results || []).map((r) => r.g);
}

/**
 * Adobe's counted messages of each entry (all its members), as `inHand` counts them
 * (src/experts.js): a Map of entry key to number.
 */
async function staffCounts(env, keys) {
  const list = JSON.stringify(keys);
  const { results } = await env.DB.prepare(`SELECT COALESCE(t.logical_thread, t.thread) AS g,
      COUNT(*) AS n
    FROM messages m JOIN threads t ON t.thread = m.thread
    WHERE ${STAFF_COUNTED.replace(/\b(staff|counted|deleted)\b/g, 'm.$1')}
      AND (t.thread IN (SELECT value FROM json_each(?1))
        OR t.logical_thread IN (SELECT value FROM json_each(?1)))
      AND COALESCE(t.logical_thread, t.thread) IN (SELECT value FROM json_each(?1))
    GROUP BY g`).bind(list).all();
  return new Map((results || []).map((r) => [r.g, r.n]));
}

/**
 * SQL, `?1` a JSON list of entry keys: each member thread of those entries and its entry's key.
 * Starts from the keys through the indexes on `thread` and `logical_thread` (a standalone
 * `COALESCE(logical_thread, thread) IN (…)` would scan every thread), then maps to the key.
 */
export const memberSql = `SELECT t.thread, COALESCE(t.logical_thread, t.thread) AS g
  FROM threads t
  WHERE (t.thread IN (SELECT value FROM json_each(?1))
    OR t.logical_thread IN (SELECT value FROM json_each(?1)))
    AND COALESCE(t.logical_thread, t.thread) IN (SELECT value FROM json_each(?1))`;

/**
 * What the reactions and resolutions of EVERY member of each entry say (`inbox` loads only the
 * root and the latest five of a re-threaded one): a Map of entry key to `{ signals, facts }`,
 * the signals as `signalFacts` and the facts as `mergeFacts` of `resolutionFacts`
 * (src/resolve.js) have them.
 */
async function memberFacts(env, keys) {
  const { results } = await env.DB.prepare(memberSql).bind(JSON.stringify(keys)).all();
  const members = new Map(keys.map((k) => [k, new Set([k])]));
  for (const r of results || []) {
    members.get(r.g).add(r.thread);
  }
  const all = [...new Set([...members.values()].flatMap((m) => [...m]))];
  const [signals, facts] = await Promise.all([signalFacts(env, all), resolutionFacts(env, all)]);
  return new Map(keys.map((k) => {
    const list = [...members.get(k)];
    return [k, {
      signals: list.flatMap((m) => signals.get(m) || []),
      facts: mergeFacts(list.map((m) => facts.get(m))),
    }];
  }));
}

/**
 * Which of `person`'s follows match each entry: `[{ g, kind, target }]`, one row per follow, over
 * the members of the entries `keys` as `followersOf` (src/follows.js) reads them: a technology
 * a member shows, its customer (or, in a public thread, one whose people posted), an area Clef
 * puts it in, a person or an account who posted in it, a conversation followed itself. D1 allows
 * a compound SELECT five terms at most: the seven are two compounds, one of their unions.
 */
async function matches(env, person, keys) {
  const { results } = await env.DB.prepare(`WITH k(g) AS (SELECT value FROM json_each(?1)),
      x AS (SELECT k.g, t.thread, t.org FROM k
        JOIN threads t ON (t.thread = k.g OR t.logical_thread = k.g) WHERE t.kind = 'channel'),
      f AS (SELECT kind, target FROM person_follows_by WHERE person = ?2)
    SELECT g, kind, target FROM (SELECT x.g, 'tech' AS kind, p.tech AS target FROM x
      JOIN thread_tech s ON s.thread = x.thread
      JOIN person_follows p ON p.tech = s.tech AND p.person = ?2
    UNION SELECT x.g, 'org', f.target FROM x JOIN f ON f.kind = 'org' AND f.target = x.org
    UNION SELECT x.g, 'org', o.org FROM x
      JOIN thread_orgs o ON o.thread = x.thread AND o.role = 'customer' AND o.dismissed_at IS NULL
        AND ${PUBLIC_NOW('o')}
      JOIN f ON f.kind = 'org' AND f.target = o.org
    UNION SELECT x.g, 'area', f.target FROM x JOIN thread_areas a ON a.thread = x.thread
      JOIN f ON f.kind = 'area' AND ${underTopic('a.area', 'f.target')}
      WHERE a.area NOT IN (${UNCOUNTED_TOPICS}))
    UNION SELECT g, kind, target FROM (SELECT x.g, 'person' AS kind, f.target AS target FROM x
      JOIN messages m ON m.thread = x.thread AND m.deleted = 0 AND m.person IS NOT NULL
      JOIN f ON f.kind = 'person' AND CAST(f.target AS INTEGER) = m.person
    UNION SELECT x.g, 'account', f.target FROM x
      JOIN messages m ON m.thread = x.thread AND m.deleted = 0
      JOIN f ON f.kind = 'account' AND f.target = m.author_key
    UNION SELECT x.g, 'thread', f.target FROM x JOIN f ON f.kind = 'thread' AND f.target = x.thread)
    ORDER BY 1, 2, 3`).bind(JSON.stringify(keys), person).all();
  return results || [];
}

/**
 * What the steering reactions say of an entry, as the browser's `signals` (ui/inbox.js) has it:
 * `others`, a colleague's 👀 since the customer last wrote (always when we wrote last), and
 * `help`, a colleague's 🛟; neither is the viewer's own.
 */
export function signalsOf(entry, me) {
  const list = (entry.signals || []).filter((x) => x.staff);
  const since = (x) => entry.last_staff === 1 || !entry.last_at || (x.at && x.at >= entry.last_at);
  return {
    others: list.some((x) => x.signal === 'seen' && x.person !== me && since(x)),
    help: list.some((x) => x.signal === 'help' && x.person !== me),
  };
}

/** Whether the viewer may work the entry (in the portal: post in it). */
async function mayHelp(env, me, entry) {
  const row = await entryOf(env, entry.thread);
  if (!row) {
    return false;
  }
  return (row.source === 'portal' ? mayPost : mayWork)(env, me)(row.teams, row);
}

/**
 * The entries `me` could help with, as the personal inbox shapes them (`inbox`, src/api.js, for
 * `personal` with `groups`), each with `hand: { reasons: [{ kind, target, name }], staff, send,
 * connect? }`, latest first (`send`: how the viewer would reply, `person` as themselves through
 * their account or `portal`; `connect: true` when that account is not connected yet; entries the
 * inbox cannot send in at all, `sendPath`, are left out): waiting on us, not resolved, and not in
 * hand (fewer than IN_HAND counted staff messages, unless a colleague asked for help with 🛟),
 * nobody else on it (no colleague's 👀 since the customer wrote), where they may work it. For
 * `me`, which under "view as" is the person looked at (read-only, as the personal inbox is);
 * never anyone else's dismissals.
 *
 * @param {Function} inbox src/api.js `inbox` (passed in: it imports this module)
 */
export async function handView(env, me, inbox, now = Date.now()) {
  const since = new Date(now - HAND_DAYS * DAY).toISOString();
  const keys = await candidates(env, me.id, since);
  let base = null;
  const out = [];
  const people = {};
  const cards = {};
  let names = null;
  let linked = null;
  for (let i = 0; i < keys.length && out.length < HAND_MAX; i += CHUNK) {
    // eslint-disable-next-line no-await-in-loop
    const page = await inbox(env, me, null, { personal: true, groups: keys.slice(i, i + CHUNK) });
    base = base || page;
    Object.assign(people, page.people);
    Object.assign(cards, page.profiles);
    const pool = (page.threads || []).filter((t) => t.kind !== 'alert' && t.kind !== 'ignore'
      && !Number(t.imported) && sendPath(env, t.source)
      && Date.parse(t.last_at || t.any_at) >= Date.parse(since));
    // eslint-disable-next-line no-await-in-loop
    const whole = pool.length ? await memberFacts(env, pool.map((t) => t.thread)) : new Map();
    // The entries as all their members show them, not as the page's few do.
    const loose = pool.map((t) => {
      const w = whole.get(t.thread);
      return w ? {
        ...t,
        signals: w.signals,
        resolution: resolution(w.facts, t.label, me.id),
      } : t;
    }).filter((t) => waitingOn(t) === 'us'
      && !isResolved(t.resolution && t.resolution.verdict, t.label)
      && !signalsOf(t, me.id).others).map((t) => ({ ...t, waiting_on: 'us' }));
    if (loose.length) {
      const list = loose.map((t) => t.thread);
      // eslint-disable-next-line no-await-in-loop
      const [counts, why, may] = await Promise.all([
        staffCounts(env, list),
        matches(env, me.id, list),
        Promise.all(loose.map((t) => mayHelp(env, me, t))),
      ]);
      if (!names && why.length) {
        // eslint-disable-next-line no-await-in-loop
        names = (await followState(env, me)).names;
      }
      const called = names || {};
      if (!linked && loose.some((t) => sendPath(env, t.source) === 'person')) {
        // eslint-disable-next-line no-await-in-loop
        linked = await connections(env, me.id);
      }
      const accounts = slackAccounts(env);
      const have = linked;
      loose.forEach((t, j) => {
        const staff = counts.get(t.thread) || 0;
        if (!may[j] || (staff >= IN_HAND && !signalsOf(t, me.id).help)) {
          return;
        }
        out.push({
          ...t,
          hand: {
            reasons: why.filter((r) => r.g === t.thread).map((r) => ({
              kind: r.kind, target: r.target, name: called[`${r.kind}:${r.target}`] || r.target,
            })),
            staff,
            send: sendPath(env, t.source),
            ...(sendPath(env, t.source) === 'person' && have
              && !have[t.source === 'slack' ? accounts[tenantOfKey(t.thread)] || 'slack' : t.source]
              ? { connect: true } : {}),
          },
        });
      });
    }
  }
  const latest = (t) => String(t.last_at || t.any_at || '');
  out.sort((a, b) => latest(b).localeCompare(latest(a)));
  return {
    ...(base || {
      personal: true, team: null, threads: [], page: { next: null, before: null },
    }),
    people,
    profiles: cards,
    threads: out.slice(0, HAND_MAX),
  };
}

/** `{ error }` with `status`, for `json`. */
const no = (error, status) => json({ error }, status);

/**
 * POST /api/hand/dismiss `{ thread }`: takes the entry `thread` (any member's key) off the
 * viewer's list, by the entry's key. Where they may work it, else 404 as a thread unseen is.
 * Idempotent: the first dismissal's time stays.
 */
export async function dismissHand(env, me, body, now = new Date()) {
  if (me.readonly) {
    return no('read-only while viewing as someone else', 403);
  }
  const key = body && typeof body.thread === 'string' ? body.thread : '';
  if (!key) {
    return no('thread is required', 400);
  }
  const entry = await entryOf(env, key);
  if (!entry || !await (entry.source === 'portal' ? mayPost : mayWork)(env, me)(entry.teams, entry)) {
    return no('no such thread', 404);
  }
  await env.DB.prepare(`INSERT OR IGNORE INTO hand_dismissals (person, thread, dismissed_at)
    VALUES (?, ?, ?)`).bind(me.id, entry.key, now.toISOString()).run();
  return json({ ok: true, thread: entry.key });
}

/**
 * DELETE /api/hand/dismiss `{ thread }`: the undo. Removes the viewer's dismissal of the entry,
 * by its key or a member's, where they may work it (else 404, as POST). Idempotent; only the
 * viewer's own rows are ever touched.
 */
export async function undoHand(env, me, body) {
  if (me.readonly) {
    return no('read-only while viewing as someone else', 403);
  }
  const key = body && typeof body.thread === 'string' ? body.thread : '';
  if (!key) {
    return no('thread is required', 400);
  }
  const entry = await entryOf(env, key);
  if (!entry || !await (entry.source === 'portal' ? mayPost : mayWork)(env, me)(entry.teams, entry)) {
    return no('no such thread', 404);
  }
  await env.DB.prepare(`DELETE FROM hand_dismissals WHERE person = ?1
    AND thread IN (SELECT value FROM json_each(?2))`).bind(me.id, JSON.stringify(entry.keys)).run();
  return json({ ok: true, thread: entry.key });
}

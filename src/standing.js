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

import { draftedHours, halveDrafted } from './drafted.js';

/*
 * The viewer's standing with each customer of their personal view, for the order of its
 * customer column (ui/inbox.js `simpleCustomers`):
 * - involvement (`score`): how much they have posted there lately, counted in posting hours, not
 *   messages: each UTC hour they posted in a customer's channels counts once, an afternoon of
 *   thirty replies as much as one of three, an hour of only drafts they accepted (the agent's or a
 *   colleague's, src/drafted.js) half, and fades with a half-life of HALF_LIFE_DAYS over
 *   REGULAR_DAYS (involvementOf);
 * - regulars: the customers whose involvement reaches REGULAR_BAR, about three posting hours this
 *   week or six a fortnight ago; for someone who posts little, REGULAR_LIGHT of their most involved
 *   customer's will do, but never less than REGULAR_FLOOR (regularsOf). Fitted to a judgement of
 *   the regulars of the ten people who use the inbox most (adobe/helix-opspile-feedback#10): a
 *   customer you work in every day is one at once, a two-week lull in one you have worked in for
 *   months keeps it, a burst of two months ago or a drive-by post does not;
 * - inactives: where the viewer has neither posted nor been mentioned in the last QUIET_DAYS;
 * - all others.
 * What the viewer took out of their regulars, or muted, starts afresh there (`setMark`); what they
 * starred is one of their regulars whatever their messages say, until they unstar it
 * (`withStarred`, added after the regulars are worked out, not part of it).
 */

const DAY = 24 * 60 * 60 * 1000;
export const REGULAR_DAYS = 90;
export const HALF_LIFE_DAYS = 14;
export const REGULAR_BAR = 3;
export const REGULAR_LIGHT = 0.4;
export const REGULAR_FLOOR = 1.5;
export const QUIET_DAYS = 14;

/** A posting hour's start in epoch ms, from its `YYYY-MM-DDTHH` (an ISO time's first 13). */
const hourAt = (hour) => Date.parse(`${String(hour).slice(0, 13)}:00:00Z`);

/**
 * The involvement with each customer of `posted` (`[{ org, hour, w }]`: one row per customer and
 * UTC hour the viewer posted in, `hour` its `YYYY-MM-DDTHH`, `w` what it weighs, 1 for an hour
 * that counts, 0 for one that does not), as of `now` (epoch ms): the sum of the hours' weights,
 * each halved every HALF_LIFE_DAYS of its age, over the last REGULAR_DAYS. A Map, org → score;
 * a customer whose hours all weigh nothing is not in it.
 */
export function involvementOf(posted, now = Date.now()) {
  const out = new Map();
  for (const r of posted || []) {
    const age = now - hourAt(r.hour);
    const w = Number(r.w ?? 1);
    if (r.org && w > 0 && age >= -DAY && age <= REGULAR_DAYS * DAY) {
      out.set(r.org, (out.get(r.org) || 0) + w * 0.5 ** (Math.max(0, age) / DAY / HALF_LIFE_DAYS));
    }
  }
  return out;
}

/**
 * The regulars among `scores` (a Map or an object, org → involvement, see involvementOf): those
 * that reach REGULAR_BAR, or REGULAR_LIGHT of the highest if that is lower, but never below
 * REGULAR_FLOOR. Org slugs, most involved first; ties go by slug.
 */
export function regularsOf(scores) {
  const rows = [...(scores instanceof Map ? scores : Object.entries(scores || {}))]
    .filter(([org, n]) => org && n > 0)
    .sort(([a, x], [b, y]) => y - x || String(a).localeCompare(String(b)));
  if (!rows.length) {
    return [];
  }
  const bar = Math.max(REGULAR_FLOOR, Math.min(REGULAR_BAR, REGULAR_LIGHT * rows[0][1]));
  return rows.filter(([, n]) => n >= bar).map(([org]) => org);
}

/**
 * The standing, from `posted` (`[{ org, hour, n, w, seen }]`: the person's posting hours of the
 * last REGULAR_DAYS by customer, see involvementOf; `seen` 0 for an hour before they muted the
 * customer, which does not make it active) and `named` (the orgs of the mentions of them in the
 * last QUIET_DAYS), as of `now` (epoch ms): `regular`, the org slugs of their regulars (see
 * regularsOf), `active`, those they posted in or were mentioned in in the last QUIET_DAYS, and
 * `score`, org → their involvement, to two places. A customer in neither is inactive; a regular
 * that is not active stays a regular (it keeps that through a lull).
 */
export function standingOf(posted, named, now = Date.now()) {
  const quiet = now - QUIET_DAYS * DAY;
  const active = new Set((named || []).filter(Boolean));
  for (const r of posted || []) {
    if (r.org && (r.seen ?? 1) && hourAt(r.hour) + 60 * 60 * 1000 > quiet) {
      active.add(r.org);
    }
  }
  const scores = involvementOf(posted, now);
  const score = Object.fromEntries([...scores]
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
    .map(([org, n]) => [org, Math.round(n * 100) / 100]));
  return { regular: regularsOf(scores), active: [...active].sort(), score };
}

/**
 * Standing `s` (standingOf) with the customers the viewer starred, `starred` (org slugs): those
 * are regulars too, whatever their messages say, and are listed as `starred`.
 */
export function withStarred(s, starred) {
  const pinned = [...new Set((starred || []).filter(Boolean))].sort();
  const regular = [...s.regular, ...pinned.filter((o) => !s.regular.includes(o))];
  return { ...s, regular, starred: pinned };
}

/**
 * The parts of customerStanding: `counted`, the standing by messages and mentions (standingOf),
 * and `starred`, the org slugs the person starred.
 */
async function standingParts(db, person, now) {
  const since = new Date(now - REGULAR_DAYS * DAY).toISOString();
  const quiet = new Date(now - QUIET_DAYS * DAY).toISOString();
  const [
    { results: posted }, { results: named }, drafted, { results: starred },
  ] = await Promise.all([
    db.prepare(`SELECT t.org, substr(m.at, 1, 13) AS hour, COUNT(*) AS n,
        MAX(m.at > COALESCE(u.unstarred_at, '') AND m.at > COALESCE(u.muted_at, '')) AS w,
        MAX(m.at > COALESCE(u.muted_at, '')) AS seen
      FROM messages m JOIN threads t ON t.thread = m.thread
        LEFT JOIN customer_marks u ON u.person = ?1 AND u.org = t.org
      WHERE m.person = ?1 AND m.deleted = 0 AND m.at >= ?2 AND t.org IS NOT NULL
      GROUP BY t.org, hour`).bind(person, since).all(),
    db.prepare(`SELECT DISTINCT t.org FROM mentions n JOIN threads t ON t.thread = n.thread
        LEFT JOIN customer_marks u ON u.person = ?1 AND u.org = t.org
      WHERE n.person = ?1 AND n.at >= ?2 AND t.org IS NOT NULL
        AND n.at > COALESCE(u.muted_at, '')`).bind(person, quiet).all(),
    draftedHours(db, person, since),
    db.prepare('SELECT org FROM customer_marks WHERE person = ?1 AND starred_at IS NOT NULL')
      .bind(person).all(),
  ]);
  return {
    counted: standingOf(halveDrafted(posted, drafted), (named || []).map((r) => r.org), now),
    starred: (starred || []).map((r) => r.org),
  };
}

/**
 * Person `person`'s standing with customers, as of `now` (epoch ms; see standingOf), with the
 * customers they starred (withStarred). By index: the person's messages (messages_person,
 * migration 0030) and mentions (mentions_person, migration 0004), the messages as one row per
 * customer and UTC hour (`n` its messages; what they posted as the app is not theirs here), an
 * hour of only accepted drafts at half its weight (src/drafted.js, by index too), and their marks
 * (customer_marks, by its key). The marks keep what came before them out: toward their regulars,
 * no message before they took a customer out of them or muted it; toward being active, no message
 * or mention before they muted it.
 */
export async function customerStanding(db, person, now = Date.now()) {
  const { counted, starred } = await standingParts(db, person, now);
  return withStarred(counted, starred);
}

/**
 * SQL: the customers person `param` (an SQL parameter, an id) muted and has not acted on since
 * (customer_marks.muted_at): a message of theirs in any thread of the customer after the mute lifts
 * it, for every channel of it. Nobody else's message, a mention of them or what they follow does
 * not. Uncorrelated, so that it is asked once per query, not once per thread.
 */
export const mutedOrgs = (param) => `SELECT u.org FROM customer_marks u
    WHERE u.person = ${param} AND u.muted_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM messages m JOIN threads x ON x.thread = m.thread
        WHERE m.person = ${param} AND m.at > u.muted_at AND x.org = u.org)`;

/** The customers person `person` muted, as `mutedOrgs` counts them: slugs, sorted. */
export async function mutedOf(db, person) {
  const { results } = await db.prepare(`${mutedOrgs('?1')} ORDER BY u.org`).bind(person).all();
  return (results || []).map((r) => r.org);
}

/** The marks a person may set on a customer, by the column that keeps each. */
export const MARKS = { star: 'starred_at', unstar: 'unstarred_at', mute: 'muted_at' };

const badTime = (t, now) => t !== null
  && (typeof t !== 'string' || Number.isNaN(Date.parse(t)) || t > now);

/**
 * Sets person `person`'s mark `mark` (MARKS) on customer `org`: to `now` (an ISO time), or with
 * `at` given (null, or an earlier time) back to what it was, for an undo. `star` puts it among
 * their regulars; `unstar` takes it out of them, so it also clears the star, and its undo puts
 * that back as `starred` (the `starred` it answered) says. A starred customer that is not a
 * regular by its posting hours only loses its star: its hours keep counting, so that a little more
 * posting makes it one again, as it would have before it was starred. A row with no mark left
 * goes. Returns `{ was }`, the mark's time before (and for `unstar`, `starred`, the star's), or
 * `{ error, status }`.
 */
export async function setMark(db, person, {
  org, mark, at, starred,
}, now = new Date().toISOString()) {
  const column = Object.hasOwn(MARKS, mark) ? MARKS[mark] : null;
  if (!column) {
    return { error: 'mark is star, unstar or mute', status: 400 };
  }
  if (typeof org !== 'string' || !org.trim() || org.length > 200) {
    return { error: 'org: a customer', status: 400 };
  }
  const undo = at !== undefined;
  const to = undo ? at : now;
  if (badTime(to, now)) {
    return { error: 'at: null, or a time before now', status: 400 };
  }
  // Unstarring clears the star; its undo puts back the one it answered, if it is given.
  const unstar = mark === 'unstar' && (!undo || starred !== undefined);
  const star = undo ? starred : null;
  if (unstar && badTime(star, now)) {
    return { error: 'starred: null, or a time before now', status: 400 };
  }
  const row = await db.prepare(`SELECT ${column} AS was, starred_at FROM customer_marks
    WHERE person = ?1 AND org = ?2`).bind(person, org).first();
  // A regular only by its star: the unstar leaves `unstarred_at` as it was.
  const starOnly = unstar && !undo && row?.starred_at
    && !(await standingParts(db, person, Date.parse(now))).counted.regular.includes(org);
  const value = starOnly ? row.was ?? null : to;
  const set = unstar ? `${column} = excluded.${column}, starred_at = ?4`
    : `${column} = excluded.${column}`;
  await db.batch([
    db.prepare(`INSERT INTO customer_marks (person, org, ${column}${unstar ? ', starred_at' : ''})
      VALUES (?1, ?2, ?3${unstar ? ', ?4' : ''})
      ON CONFLICT (person, org) DO UPDATE SET ${set}`)
      .bind(person, org, value, ...(unstar ? [star] : [])),
    db.prepare(`DELETE FROM customer_marks WHERE person = ?1 AND org = ?2
      AND unstarred_at IS NULL AND muted_at IS NULL AND starred_at IS NULL`).bind(person, org),
  ]);
  return {
    was: row?.was ?? null,
    ...(mark === 'unstar' ? { starred: row?.starred_at ?? null } : {}),
  };
}

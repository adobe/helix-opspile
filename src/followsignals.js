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

import { messageVectorId, vectorsByIds } from './vectors.js';
import { countedArea } from './areas.js';

/**
 * The follow model's signals (src/followmodel.js), the same for the suggestions of one person
 * (src/followsuggest.js) and for the daily fit over many (src/followmodels.js): each is what the
 * posts of `people` (ids) said between `from` and `to` (ISO), as `Map<person, { tech, area, org }>`
 * of Maps from a product's, topic's or customer's id to a number. Numbers only: nothing here is
 * shown to anyone; what the suggestions name is checked there.
 */

const KINDS = ['tech', 'area', 'org'];
const empty = () => ({ tech: new Map(), area: new Map(), org: new Map() });
const ENTRY = 'COALESCE(t.logical_thread, t.thread)';
/** A customer of a conversation: none of the unassigned (`_…`). */
const REAL_ORG = "t.org IS NOT NULL AND t.org NOT LIKE '\\_%' ESCAPE '\\'";

/** SQL that joins thread row `t` to its tag of `kind`, and the tag's column. */
const TAGS = {
  tech: { join: 'JOIN thread_tech g ON g.thread = t.thread', col: 'g.tech', where: '' },
  // The areas, as before there were topics under them, and none uncounted (src/areas.js).
  area: {
    join: 'JOIN thread_areas g ON g.thread = t.thread', col: 'g.area', where: `AND ${countedArea('g.area')}`,
  },
  org: { join: '', col: 't.org', where: `AND ${REAL_ORG}` },
};

/** Rows `{ person, id, n }` of each kind, into `Map<person, { tech, area, org }>`. */
function byPerson(people, rowsByKind) {
  const out = new Map(people.map((p) => [p, empty()]));
  KINDS.forEach((kind, i) => {
    for (const r of rowsByKind[i] || []) {
      const of = out.get(r.person) || empty();
      of[kind].set(r.id, (of[kind].get(r.id) || 0) + r.n);
      out.set(r.person, of);
    }
  });
  return out;
}

const SPAN = `m.person IN (SELECT value FROM json_each(?1)) AND m.at >= ?2 AND m.at < ?3
      AND m.counted = 1 AND m.deleted = 0`;

/**
 * The conversations each of `people` replied in (counted, undeleted posts, accepted drafts too;
 * by `messages_person_at`): of each tag, how many. `orgWhere(alias)`, SQL, narrows the customers
 * (the suggestions: to those of the viewer's personal view).
 */
export async function repliedBy(env, people, from, to, { orgWhere = null } = {}) {
  const ask = (kind) => {
    const tag = TAGS[kind];
    const more = kind === 'org' && orgWhere ? `AND ${orgWhere('t')}` : '';
    return env.DB.prepare(`WITH e AS (
        SELECT DISTINCT m.person AS p, COALESCE(x.logical_thread, x.thread) AS k FROM messages m
          JOIN threads x ON x.thread = m.thread
        WHERE ${SPAN} AND x.kind = 'channel')
      SELECT e.p AS person, ${tag.col} AS id, COUNT(DISTINCT e.k) AS n FROM e
        JOIN threads t ON t.thread = e.k OR t.logical_thread = e.k ${tag.join}
      WHERE t.kind = 'channel' ${tag.where} ${more} GROUP BY e.p, ${tag.col}`)
      .bind(JSON.stringify(people), from, to).all();
  };
  const res = await Promise.all(KINDS.map(ask));
  return byPerson(people, res.map((r) => r.results));
}

/**
 * The conversations of the channels each of `people` posted in, begun before `to` and active
 * since `from`: of each tag, how many. `orgWhere` as for `repliedBy`.
 */
export async function channelsBy(env, people, from, to, { orgWhere = null } = {}) {
  const ask = (kind) => {
    const tag = TAGS[kind];
    const more = kind === 'org' && orgWhere ? `AND ${orgWhere('t')}` : '';
    return env.DB.prepare(`WITH c AS (
        SELECT DISTINCT m.person AS p, m.source, m.channel_id FROM messages m WHERE ${SPAN})
      SELECT c.p AS person, ${tag.col} AS id, COUNT(DISTINCT ${ENTRY}) AS n FROM c
        JOIN threads t ON t.channel_id = c.channel_id AND t.source = c.source ${tag.join}
      WHERE t.kind = 'channel' AND t.last_at >= ?2 AND COALESCE(t.root_at, t.last_at) < ?3
        ${tag.where} ${more}
      GROUP BY c.p, ${tag.col}`).bind(JSON.stringify(people), from, to).all();
  };
  const res = await Promise.all(KINDS.map(ask));
  return byPerson(people, res.map((r) => r.results));
}

/** What each of `people` follows themselves: `Map<person, { tech: Set, area: Set, org: Set }>`. */
export async function followsOf(env, people) {
  const out = new Map(people.map((p) => [p, { tech: new Set(), area: new Set(), org: new Set() }]));
  if (!people.length) {
    return out;
  }
  const list = JSON.stringify(people);
  const [{ results: tech }, { results: by }] = await Promise.all([
    env.DB.prepare(`SELECT person, tech AS target FROM person_follows
      WHERE person IN (SELECT value FROM json_each(?))`).bind(list).all(),
    env.DB.prepare(`SELECT person, kind, target FROM person_follows_by
      WHERE person IN (SELECT value FROM json_each(?)) AND kind IN ('area', 'org')`).bind(list).all(),
  ]);
  for (const r of tech || []) {
    out.get(r.person)?.tech.add(r.target);
  }
  for (const r of by || []) {
    out.get(r.person)?.[r.kind].add(r.target);
  }
  return out;
}

/** Colleagues of each person that count for `peersBy`: those they posted with most. */
export const PEERS = 10;

/**
 * What the colleagues each of `people` posts with most (PEERS of them, Adobe's, by the
 * threads they both posted in) follow: of each tag, the share of those colleagues, weighted by
 * the threads shared, that follow it (0 to 1). `peers` (the colleagues, by person) comes too.
 */
export async function peersBy(env, people, from, to) {
  const { results } = await env.DB.prepare(`WITH e AS (
      SELECT DISTINCT m.person AS p, m.thread AS k FROM messages m WHERE ${SPAN})
    SELECT e.p AS person, o.person AS peer, COUNT(DISTINCT e.k) AS n FROM e
      JOIN messages o ON o.thread = e.k
    WHERE o.person IS NOT NULL AND o.person != e.p AND o.staff = 1 AND o.counted = 1
      AND o.deleted = 0 AND o.at >= ?2 AND o.at < ?3
    GROUP BY e.p, o.person`).bind(JSON.stringify(people), from, to).all();
  const peers = new Map(people.map((p) => [p, []]));
  for (const r of results || []) {
    peers.set(r.person, [...(peers.get(r.person) || []), { id: r.peer, n: r.n }]);
  }
  for (const [p, list] of peers) {
    peers.set(p, list.sort((a, b) => b.n - a.n || a.id - b.id).slice(0, PEERS));
  }
  const ids = [...new Set([...peers.values()].flat().map((x) => x.id))];
  const follows = await followsOf(env, ids);
  const out = new Map(people.map((p) => [p, empty()]));
  for (const [p, list] of peers) {
    const total = list.reduce((s, x) => s + x.n, 0);
    const of = out.get(p);
    for (const { id, n } of list) {
      const f = follows.get(id);
      for (const kind of KINDS) {
        for (const target of f ? f[kind] : []) {
          of[kind].set(target, (of[kind].get(target) || 0) + n / total);
        }
      }
    }
  }
  return { signal: out, peers };
}

/**
 * What the teams of each of `people` follow: technologies (`team_follows`), areas
 * (`team_follows_by`) and customers (follow rules of field `org`, `^<slug>$`), as 1s.
 */
export async function teamBy(env, people) {
  const list = JSON.stringify(people);
  const [{ results: tech }, { results: area }, { results: org }] = await Promise.all([
    env.DB.prepare(`SELECT DISTINCT m.person, f.tech AS id FROM team_members m
      JOIN team_follows f ON f.team = m.team WHERE m.person IN (SELECT value FROM json_each(?))`)
      .bind(list).all(),
    env.DB.prepare(`SELECT DISTINCT m.person, f.target AS id FROM team_members m
      JOIN team_follows_by f ON f.team = m.team AND f.kind = 'area'
      WHERE m.person IN (SELECT value FROM json_each(?))`).bind(list).all(),
    env.DB.prepare(`SELECT DISTINCT m.person, SUBSTR(r.pattern, 2, LENGTH(r.pattern) - 2) AS id
      FROM team_members m JOIN rules r ON r.target = 'follow' AND r.field = 'org'
        AND r.value = m.team
      WHERE m.person IN (SELECT value FROM json_each(?))`).bind(list).all(),
  ]);
  const one = (rows) => (rows || []).map((r) => ({ ...r, n: 1 }));
  return byPerson(people, [one(tech), one(area), one(org)]);
}

/**
 * Every product's and topic's conversations everywhere, by the entry's last activity: those of
 * the TREND_DAYS before `to` (`recent`) and of the TREND_DAYS before those (`before`), as
 * `{ tech: Map, area: Map }` of `{ recent, before }`.
 */
export async function trendAt(env, to, days) {
  const at = Date.parse(to);
  const from = new Date(at - 2 * days * 86400000).toISOString();
  const split = new Date(at - days * 86400000).toISOString();
  const count = (table, col, where = '') => env.DB.prepare(`SELECT g.${col} AS id,
      COUNT(DISTINCT CASE WHEN t.last_at >= ?2 THEN ${ENTRY} END) AS recent,
      COUNT(DISTINCT CASE WHEN t.last_at < ?2 THEN ${ENTRY} END) AS before
    FROM ${table} g JOIN threads t ON t.thread = g.thread
    WHERE t.kind = 'channel' AND t.last_at >= ?1 AND t.last_at < ?3 ${where} GROUP BY g.${col}`)
    .bind(from, split, to).all();
  const [{ results: tech }, { results: area }] = await Promise.all([
    count('thread_tech', 'tech'), count('thread_areas', 'area', TAGS.area.where),
  ]);
  const byId = (rows) => new Map((rows || [])
    .map((r) => [r.id, { recent: r.recent, before: r.before }]));
  return { tech: byId(tech), area: byId(area) };
}

/** Of a person's own messages, the latest this many with a vector make what they work on. */
export const OWN_VECTORS = 24;
/** Threads looked at around it: Vectorize's most with metadata. */
export const NEAR_K = 50;
/** Below this similarity (bge, cosine), a thread is not like their work. */
export const NEAR_MIN = 0.5;
/** And not much less similar than the closest. */
export const NEAR_WINDOW = 0.15;

/** The mean of vectors, of unit length. */
function mean(vectors) {
  const sum = vectors[0].map((_, i) => vectors.reduce((s, v) => s + v[i], 0));
  const norm = Math.sqrt(sum.reduce((s, x) => s + x * x, 0)) || 1;
  return sum.map((x) => x / norm);
}

/**
 * What is like person `me`'s work by meaning (CONTENT, src/vectors.js): the mean of the vectors
 * of their latest OWN_VECTORS messages before `to`, and the conversations closest to it begun
 * before `to`, of threads they did not post in. Each tag's share of how much closer than the
 * weakest that still counts those threads are (0 to 1), as `{ tech, area, org }`; all empty
 * without the index or without messages with vectors (it says nothing), null when Vectorize or
 * D1 fails (it does not know): the suggestions take that as a signal less, the daily fit as no
 * fit (`signalsOf`'s `strict`), as a failure is not an answer.
 */
export async function meaningOf(env, me, from, to) {
  const out = empty();
  if (!env.CONTENT || typeof env.CONTENT.getByIds !== 'function') {
    return out;
  }
  try {
    const { results: own } = await env.DB.prepare(`SELECT m.source, m.tenant, m.channel_id, m.id
      FROM messages m WHERE m.person = ?1 AND m.at >= ?2 AND m.at < ?3 AND m.counted = 1
        AND m.deleted = 0 AND m.embedded IS NOT NULL
      ORDER BY m.at DESC LIMIT ${OWN_VECTORS}`).bind(me, from, to).all();
    if (!(own || []).length) {
      return out;
    }
    const ids = await Promise.all(own.map((m) => messageVectorId(`${m.source}:${m.tenant}:${m.channel_id}:${m.id}`)));
    const found = await vectorsByIds(env.CONTENT, ids);
    const values = (found || []).map((v) => v && v.values && [...v.values])
      .filter((v) => v && v.length);
    if (!values.length) {
      return out;
    }
    const { matches } = await env.CONTENT.query(mean(values), {
      topK: NEAR_K,
      filter: { type: 'thread', at: { $lt: Math.floor(Date.parse(to) / 1000) } },
      returnMetadata: 'indexed',
    });
    const near = (matches || []).filter((m) => m && m.metadata && m.metadata.thread);
    if (!near.length) {
      return out;
    }
    const { results: theirs } = await env.DB.prepare(`SELECT DISTINCT thread FROM messages
      WHERE person = ? AND thread IN (SELECT value FROM json_each(?))`)
      .bind(me, JSON.stringify(near.map((m) => m.metadata.thread))).all();
    const mine = new Set((theirs || []).map((r) => r.thread));
    const others = near.filter((m) => !mine.has(m.metadata.thread));
    if (!others.length) {
      return out;
    }
    const floor = Math.max(NEAR_MIN, Math.max(...others.map((m) => m.score)) - NEAR_WINDOW);
    const gain = new Map(others.filter((m) => m.score > floor)
      .map((m) => [m.metadata.thread, m.score - floor]));
    const total = [...gain.values()].reduce((s, g) => s + g, 0);
    if (!total) {
      return out;
    }
    const keys = JSON.stringify([...gain.keys()]);
    const [{ results: tech }, { results: area }, { results: org }] = await Promise.all([
      env.DB.prepare(`SELECT thread, tech AS id FROM thread_tech
        WHERE thread IN (SELECT value FROM json_each(?))`).bind(keys).all(),
      env.DB.prepare(`SELECT g.thread, g.area AS id FROM thread_areas g
        WHERE g.thread IN (SELECT value FROM json_each(?)) ${TAGS.area.where}`).bind(keys).all(),
      env.DB.prepare(`SELECT t.thread, t.org AS id FROM threads t
        WHERE t.thread IN (SELECT value FROM json_each(?)) AND t.kind = 'channel' AND ${REAL_ORG}`)
        .bind(keys).all(),
    ]);
    KINDS.forEach((kind, i) => {
      for (const r of [tech, area, org][i] || []) {
        out[kind].set(r.id, (out[kind].get(r.id) || 0) + gain.get(r.thread) / total);
      }
    });
    return out;
  } catch (e) {
    console.error(JSON.stringify({ route: 'followsignals', meaning: 'error', error: e.message }));
    return null;
  }
}

/** Vectorize calls of `meaningOf` at once, for the daily fit's many people. */
export const NEAR_AT_ONCE = 6;

/** `meaningOf` of each of `people`, NEAR_AT_ONCE at a time: `[[person, signal]]`. */
async function nearBy(env, people, from, to, strict) {
  const out = [];
  for (let i = 0; i < people.length; i += NEAR_AT_ONCE) {
    // eslint-disable-next-line no-await-in-loop
    const batch = await Promise.all(people.slice(i, i + NEAR_AT_ONCE)
      .map((p) => meaningOf(env, p, from, to).then((m) => [p, m])));
    // Strict, the first lookup that failed ends it: the rest would only be asked in vain.
    if (strict && batch.some(([, m]) => m === null)) {
      throw new Error('a meaning lookup failed');
    }
    out.push(...batch.filter(([, m]) => m !== null));
  }
  return out;
}

/**
 * Every signal of `people` between `from` and `to`: `Map<person, { [kind]: Map<id, counts> }>`,
 * counts as src/followmodel.js `inputsOf` takes them, `trend` the same for everyone. `orgWhere`
 * narrows the customers of `replied` and `channels` (see `repliedBy`); `meaning` is asked for
 * the people of `vectors` only (each is two Vectorize calls). `trend`, given, is not asked again.
 * `strict`: a meaning lookup that fails throws, instead of being a signal less (the daily fit).
 */
export async function signalsOf(env, people, from, to, {
  orgWhere = null, vectors = people, trendDays = 30, trend: given = null, strict = false,
} = {}) {
  const [replied, channels, peers, team, trend, meaning] = await Promise.all([
    repliedBy(env, people, from, to, { orgWhere }),
    channelsBy(env, people, from, to, { orgWhere }),
    peersBy(env, people, from, to),
    teamBy(env, people),
    given || trendAt(env, to, trendDays),
    nearBy(env, vectors, from, to, strict),
  ]);
  const near = new Map(meaning);
  const out = new Map();
  for (const p of people) {
    const of = {};
    for (const kind of KINDS) {
      const ids = new Set([
        ...replied.get(p)[kind].keys(), ...channels.get(p)[kind].keys(),
        ...peers.signal.get(p)[kind].keys(), ...team.get(p)[kind].keys(),
        ...(near.get(p) ? near.get(p)[kind].keys() : []),
      ]);
      of[kind] = new Map([...ids].map((id) => [id, {
        replied: replied.get(p)[kind].get(id) || 0,
        channels: channels.get(p)[kind].get(id) || 0,
        meaning: near.get(p) ? near.get(p)[kind].get(id) || 0 : 0,
        peers: peers.signal.get(p)[kind].get(id) || 0,
        team: team.get(p)[kind].get(id) || 0,
      }]));
    }
    out.set(p, of);
  }
  return { signals: out, trend, peers: peers.peers };
}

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
 * What the Topics page reads of the tree (docs/ARCHITECTURE.md, "Topic maps", "Trends"):
 *
 * - `topicTree`: every path of every team's tree, as the page names and counts it (its row,
 *   `TOPIC_ROWS`), and Clef's answers by path (`thread_areas`) of the map's threads: the bubbles
 *   of the map, a bubble per path, named and placed from the files.
 * - `clusterPaths`: which file each cluster of the kept maps matched (`topic_matches`, and the
 *   drafts written of the clusters that matched none), for the addresses of the clusters from
 *   before the page showed the files (`topic:<n>`).
 * - `proposedTopics`: the page's New and proposed: the drafts, the splits proposed (their parts
 *   under their topic), the Features proposed for the catalog and the drafts alike enough to
 *   merge, with their counts, Clef's check, the agent's review and examples the viewer may see.
 * - `taxonomyEvents`: the weeks a topic was born, split, merged, moved or retired, and those the
 *   catalog or the areas changed, which the trends mark.
 *
 * Who sees what: the page is every internal user's, and so is every thread (src/shares.js
 * `maySee`), but for one of an individual channel, which only who may work it is shown
 * (`mayWork`). A thread the viewer may not see is counted, never named or quoted.
 */

import {
  CONFIRMED, parentOf, TOPIC_ROWS,
} from './areas.js';
import { maySee, mayWork, teamsOf } from './shares.js';
import {
  ANSWERED, BY, CENTRE_MATCH, centreSim, foundTopics, INBOX_WRITTEN, jaccard, MATCH,
} from './topicdrafts.js';
import { balanceProposals } from './topicbalance.js';
import { reviewedTopics } from './topicreviews.js';
import { unpackVectors } from './trends.js';

/** Examples a row of New and proposed quotes, at most, and the threads it looks through. */
export const EXAMPLES = 3;
const LOOKED_AT = 12;
/** The stage 4 and 6 kinds of a candidate the catalog is proposed: one product's, a Feature. */
const CATALOG_KINDS = ['product', 'feature'];

const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};
const unpack = (s) => (s ? unpackVectors(s)[0] : null);

/** SQL, `t` threads: a thread of an individual channel (src/individual.js). */
const INDIVIDUAL = (t) => `EXISTS (SELECT 1 FROM channel_audiences c WHERE c.source = ${t}.source
    AND c.tenant = ${t}.tenant AND c.channel_id = ${t}.channel_id AND c.audience = 'individual')`;

/**
 * The rows of every path once (`TOPIC_ROWS`), with `counted`: confirmed, on, and under counted
 * paths all the way up, what the map, the trends and the follows count by default (a confirmed
 * part of a draft topic is asked in the drafts' calls, src/label.js askDown, and counts no more
 * than its draft).
 */
export async function treeRows(env) {
  const { results } = await env.DB.prepare(`SELECT team, id, name, what, enabled, status, parent,
      depth, changed_by, changed_at, confirmed_at FROM (${TOPIC_ROWS}) ORDER BY depth, id`).all()
    .catch(() => ({ results: [] }));
  const by = new Map();
  for (const r of results || []) {
    const parent = r.parent || parentOf(r.id);
    const up = parent ? by.get(parent) : null;
    const own = Boolean(r.enabled) && (r.status || CONFIRMED) === CONFIRMED;
    by.set(r.id, {
      id: r.id,
      team: r.team,
      name: r.name,
      what: r.what,
      parent,
      depth: Number(r.depth) || r.id.split('/').length,
      status: r.status || CONFIRMED,
      enabled: Boolean(r.enabled),
      counted: own && (!parent || Boolean(up?.counted)),
      // A draft's own (none drafted: a person's, or from before), what the trends' marks read.
      asked: Boolean(r.enabled) && ['draft', CONFIRMED].includes(r.status || CONFIRMED)
        && (!parent || Boolean(up?.asked)),
      by: r.changed_by || null,
      at: r.changed_at || null,
      confirmedAt: r.confirmed_at || null,
    });
  }
  return by;
}

/**
 * The tree as the map draws it (GET /api/topics `tree`): `{ paths: [{ id, name, what, parent,
 * depth, status, counted }], threads: { key: [index into paths] } }`, Clef's answers
 * (`thread_areas`, at TOPIC_MIN or above) of the map's threads `keys` by path, of every path a team
 * has that is a draft or confirmed; a dismissed or a retired one is no bubble.
 */
export async function topicTree(env, keys) {
  const rows = await treeRows(env);
  const paths = [...rows.values()].filter((r) => r.asked || r.counted);
  const index = new Map(paths.map((p, i) => [p.id, i]));
  const threads = {};
  const list = [...new Set(keys)];
  // In slices, each read by index (thread_areas' key), so a map of thousands of threads is a few
  // reads, each well within what D1 binds.
  const slices = [];
  for (let i = 0; i < list.length; i += 400) {
    slices.push(list.slice(i, i + 400));
  }
  const found = await Promise.all(slices.map((slice) => env.DB.prepare(`SELECT a.thread, a.area
      FROM thread_areas a WHERE a.thread IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(slice)).all()
    .then((r) => r.results || [])
    .catch(() => [])));
  for (const r of found.flat()) {
    const i = index.get(r.area);
    if (i !== undefined) {
      (threads[r.thread] ||= []).push(i);
    }
  }
  for (const k of Object.keys(threads)) {
    threads[k].sort((a, b) => a - b);
  }
  return {
    paths: paths.map((p) => ({
      id: p.id,
      name: p.name,
      what: p.what,
      parent: p.parent,
      depth: p.depth,
      status: p.status,
      counted: p.counted,
    })),
    threads,
  };
}

/**
 * The file each cluster of the kept maps stands for now, `{ [map]: { [cluster]: { path, by } } }`:
 * the reconcile's match (by Clef's answers, its centre, or a topic it is inside, `covered`), else
 * the draft the cron wrote of it; a path moved since is the path it moved to (`topic_moves`), and
 * one no team's tree has any more none.
 */
export async function clusterPaths(env) {
  const [{ results: matched }, { results: written }, { results: moves }, rows] = await Promise.all([
    env.DB.prepare(`SELECT m.map, m.cluster, m.path, m.by FROM topic_matches m
      JOIN topic_maps t ON t.id = m.map`).all().catch(() => ({ results: [] })),
    env.DB.prepare(`SELECT c.map, c.cluster, c.path FROM topic_candidates c
      JOIN topic_maps t ON t.id = c.map
      WHERE c.path IS NOT NULL AND c.kind IN ('topic', 'team') AND c.state IN ('written', 'matched')`)
      .all().catch(() => ({ results: [] })),
    env.DB.prepare('SELECT old, topic FROM topic_moves ORDER BY team = \'admin\' DESC, team').all()
      .catch(() => ({ results: [] })),
    treeRows(env),
  ]);
  const moved = new Map();
  for (const m of moves || []) {
    if (!moved.has(m.old)) {
      moved.set(m.old, m.topic);
    }
  }
  const now = (path) => {
    let p = path;
    for (let i = 0; i < 4 && !rows.has(p) && moved.has(p); i += 1) {
      p = moved.get(p);
    }
    return rows.has(p) ? p : null;
  };
  const out = {};
  const put = (r, by) => {
    const path = now(r.path);
    if (!out[r.map]) {
      out[r.map] = {};
    }
    if (path && !out[r.map][r.cluster]) {
      out[r.map][r.cluster] = { path, by };
    }
  };
  for (const r of matched || []) {
    put(r, r.by);
  }
  for (const r of written || []) {
    put(r, 'draft');
  }
  return out;
}

// ---- who may see an example ---------------------------------------------------------------------

/**
 * Whether `me` may have thread row `row` (its `thread`, `team`, `source`, `tenant`, `channel_id`,
 * `individual`) quoted: as they may see it (`maySee`), and one of an individual channel only who
 * may work it (its teams', its people's, `mayWork`). Asked once per channel and viewer
 * (`channel(row)`, the channel's teams and people, without the thread); of an individual channel
 * they do not work, a thread is asked on its own (`thread(row)`: a follow of it, or of what it
 * shows, by them or their team), which `examplesOf` does only for the few it may quote.
 */
export function quotable(env, me) {
  const seen = new Map();
  const once = (key, fn) => {
    if (!seen.has(key)) {
      seen.set(key, fn().catch(() => false));
    }
    return seen.get(key);
  };
  const channel = (row) => once(`${row.source}:${row.tenant}:${row.channel_id}`, async () => {
    const place = {
      team: row.team, source: row.source, tenant: row.tenant, channel_id: row.channel_id,
    };
    const teams = await teamsOf(env, place);
    return row.individual ? mayWork(env, me)(teams, place) : maySee(env, me)(teams, place);
  });
  const thread = (row) => once(`thread:${row.thread}`, async () => (
    mayWork(env, me)(await teamsOf(env, row), row)));
  const may = async (row) => (await channel(row)) || (row.individual && thread(row));
  return Object.assign(may, { channel, thread });
}

/**
 * Of the threads of each of `groups` (`[{ id, keys? }]`: a path, whose threads are Clef's
 * answers, or the thread keys of a proposal), how many there are and how many customers, and up
 * to EXAMPLES the viewer may see, the likeliest first: `Map(id → { threads, customers, examples:
 * [{ key, title, org, team, at }], unseen })`, `unseen` those of them the viewer may not see (of an
 * individual channel they do not work), counted, never named.
 */
export async function examplesOf(env, me, groups) {
  const out = new Map();
  const may = quotable(env, me);
  const paths = groups.filter((g) => !g.keys).map((g) => g.id);
  const COLS = `t.thread, t.team, t.source, t.tenant, t.channel_id, t.org, t.root_at,
    COALESCE(l.title, t.title) AS title, COALESCE(o.type, 'customer') AS org_type,
    ${INDIVIDUAL('t')} AS individual`;
  const rows = [];
  if (paths.length) {
    const { results } = await env.DB.prepare(`SELECT a.area AS id, a.p, ${COLS}
      FROM thread_areas a JOIN threads t ON t.thread = a.thread
        LEFT JOIN labels l ON l.thread = t.thread LEFT JOIN orgs o ON o.slug = t.org
      WHERE a.area IN (SELECT value FROM json_each(?)) AND t.kind = 'channel'
      ORDER BY a.area, a.p DESC, t.last_at DESC`).bind(JSON.stringify(paths)).all()
      .catch(() => ({ results: [] }));
    rows.push(...(results || []));
  }
  for (const g of groups.filter((x) => x.keys)) {
    // eslint-disable-next-line no-await-in-loop
    const { results } = await env.DB.prepare(`SELECT ? AS id, NULL AS p, ${COLS}
      FROM threads t LEFT JOIN labels l ON l.thread = t.thread LEFT JOIN orgs o ON o.slug = t.org
      WHERE t.thread IN (SELECT value FROM json_each(?)) AND t.kind = 'channel'`)
      .bind(g.id, JSON.stringify(g.keys.slice(0, 2000))).all().catch(() => ({ results: [] }));
    // In the proposal's order: its most typical first.
    const order = new Map(g.keys.map((k, i) => [k, i]));
    rows.push(...(results || []).sort((a, b) => order.get(a.thread) - order.get(b.thread)));
  }
  const by = new Map();
  for (const r of rows) {
    (by.get(r.id) || by.set(r.id, []).get(r.id)).push(r);
  }
  for (const g of groups) {
    const list = by.get(g.id) || [];
    const customers = new Set(list.filter((r) => r.org && r.org_type === 'customer').map((r) => r.org));
    const examples = [];
    let looked = 0;
    for (const r of list) {
      if (examples.length >= EXAMPLES || looked >= LOOKED_AT) {
        break;
      }
      looked += 1;
      // eslint-disable-next-line no-await-in-loop
      if (await may(r)) {
        examples.push({
          key: r.thread, title: r.title || '', org: r.org, team: r.team, at: r.root_at,
        });
      }
    }
    // The threads of an individual channel the viewer does not work, counted: by channel, so a
    // busy one costs one lookup; a thread of one asked on its own only where it was looked at
    // for an example above (a thread they follow further down is counted too, never named).
    const shown = new Set(examples.map((x) => x.key));
    let unseen = 0;
    for (const r of list.filter((x) => x.individual)) {
      // eslint-disable-next-line no-await-in-loop
      unseen += (await may.channel(r)) || shown.has(r.thread) ? 0 : 1;
    }
    out.set(g.id, {
      threads: list.length, customers: customers.size, examples, unseen,
    });
  }
  return out;
}

// ---- decisions ----------------------------------------------------------------------------------

/**
 * Why a path was split, as its row of `topic_splits` has it (src/topicsplit.js splitReasons): a
 * JSON list of reason ids (`["share", "threads"]`), or, in rows from before, an object of them
 * (`{ "threads": true }`). The ids, either way; none for anything else.
 */
export function splitReasons(why) {
  const v = typeof why === 'string' ? parse(why, null) : why;
  if (Array.isArray(v)) {
    return v.filter((x) => typeof x === 'string' && x);
  }
  if (v && typeof v === 'object') {
    return Object.keys(v).filter((k) => v[k]);
  }
  return [];
}

/** What a split's part not written yet waits on (src/topicsplit.js), said short; else nothing. */
const PART_WAITS = {
  new: 'parts being written',
  named: 'parts being written',
  checked: 'parts being written',
  writing: 'parts being written',
  waiting: 'waiting for other splits',
  later: 'waiting for other splits',
  once: 'needs one more map',
};
/** Of several, the one said: what the system does now first, then what it waits for. */
const WAIT_ORDER = ['parts being written', 'waiting for other splits', 'needs one more map'];

/**
 * The key a decision of `kind` is known by (to the prepared-decisions cron, which prepares the
 * agent's change of it): a catalog or balance proposal its own `key`, a split its path, a merge
 * its two paths, a draft its path.
 */
export function decisionKey(kind, item) {
  const of = {
    split: () => `split:${item.path}`,
    merge: () => `merge:${item.from}>${item.into}`,
    draft: () => `draft:${item.id}`,
    half: () => `half:${item.team}:${item.id}`,
  }[kind];
  return of ? of() : item.key || `${kind}:${item.id || item.path || ''}`;
}

/**
 * The agent's prepared change of an item, as the page may show it: only a finished run's, which
 * says what to do (`summary`) and the change (`change.kind`). A failed or half run is none, and
 * its item stays gathering until it is prepared again (a failure is not an answer).
 */
function preparedOf(p) {
  if (!p || typeof p.summary !== 'string' || !p.summary.trim() || !p.change?.kind) {
    return null;
  }
  return {
    at: p.at || null,
    by: p.by || null,
    summary: p.summary.trim(),
    change: p.change,
    commit: p.commit || null,
  };
}

/**
 * The decision of an item of New and proposed (docs/ARCHITECTURE.md, "Topic maps"): `{ state,
 * waiting, prepared }`, `ready` when a person can decide it now, else `gathering` with what it
 * waits for. The one place that says so, from what the item's rows say, and `prepared`, the
 * agent's prepared change of it (the prepared-decisions cron's, by `decisionKey`):
 * - `draft`: ready, but while its knowledge base's agent reviews it ("agent is reviewing it");
 * - `split`: ready once nothing of it waits on the system: a part still to be named, checked or
 *   written, one waiting for other splits, or found in one map only ("needs one more map");
 * - `merge`, `half`: ready (Clef's answers suggest it; a half-done merge waits to be finished);
 * - `catalog`: ready once its catalog team's agent prepared the change (src/topicdecisions.js),
 *   else "agent is preparing it", or "in no team's catalog" where no agent would;
 * - `balance` (src/topicbalance.js, its `state`): of one map ("needs one more map"), waiting on
 *   another (its own `waiting`), else as a catalog proposal.
 */
export function decisionOf(kind, item, { prepared = null } = {}) {
  const ready = (p = null) => ({ state: 'ready', waiting: null, prepared: p });
  const gathering = (waiting, p = null) => ({ state: 'gathering', waiting, prepared: p });
  const p = preparedOf(prepared);
  if (kind === 'draft') {
    return item.review?.state === 'open' ? gathering('agent is reviewing it', p) : ready(p);
  }
  if (kind === 'split') {
    const waits = new Set((item.parts || []).map((x) => PART_WAITS[x.state]).filter(Boolean));
    const wait = WAIT_ORDER.find((w) => waits.has(w));
    if (wait) {
      return gathering(wait, p);
    }
    return (item.drafts || []).length ? ready(p) : gathering('no part proposed yet', p);
  }
  if (kind === 'merge' || kind === 'half') {
    return ready(p);
  }
  if (kind === 'balance' && item.state === 'once') {
    return gathering('needs one more map', p);
  }
  if (kind === 'balance' && item.state === 'waiting') {
    return gathering(item.waiting || 'waiting for another change', p);
  }
  if (kind === 'catalog' && !p && !(item.teams || []).length) {
    // No team's catalog has its technology: no agent prepares it.
    return gathering('in no team\'s catalog');
  }
  return p ? ready(p) : gathering('agent is preparing it');
}

// ---- New and proposed ---------------------------------------------------------------------------

/**
 * Two confirmed topics beside each other are alike enough to merge when, of the threads Clef
 * asked both, this share of the smaller's threads are the other's too. Production's confirmed
 * pairs, December 2026: the one merged by hand at 0.96 (23 of its 24 such threads, 23 of 37 of
 * all its threads), every other pair at 0.50 or less.
 */
export const SHARED_MATCH = 0.7;
/** The smaller topic's threads among those Clef asked both, at least, for SHARED_MATCH to count. */
export const SHARED_MIN = 5;

/**
 * Pairs of topics beside each other (one parent) alike enough to merge (`[{ from, into, by,
 * score, fromTeam, intoTeam }]`, `from` the one that would go into `into`, each of the knowledge
 * base of the file the taxonomy picks for it, `TOPIC_ROWS`, which may be two):
 * - of which one is a draft: as the reconcile matches a cluster with a file (src/topicdrafts.js
 *   matchCluster), by Clef's answers, the yes-threads of the two at MATCH (Jaccard) where Clef
 *   asked both on ANSWERED of their parent's threads, else by their centres (`topic_centres`,
 *   CENTRE_MATCH in the newest reconciled map's space) while either has too few answers. Into a
 *   confirmed one before a draft, into the bigger of two drafts;
 * - both confirmed: by Clef's answers, of the threads it asked both (`labels.subtopics`), the
 *   share of the smaller's yes-threads (`thread_areas`) that are the other's too, at SHARED_MATCH,
 *   once the smaller has SHARED_MIN of them (a confirmed topic is asked of its parent's threads
 *   as the backfill gets to them, so of two asked since different weeks only the threads both
 *   were asked of compare), else by their centres as a draft's; into the bigger.
 */
export async function mergeSuggestions(env, rows) {
  const live = [...rows.values()].filter((r) => r.depth > 1 && r.enabled
    && ['draft', CONFIRMED].includes(r.status));
  const drafts = live.filter((r) => r.status === 'draft');
  const confirmedUnder = new Map();
  for (const r of live.filter((x) => x.status === CONFIRMED)) {
    confirmedUnder.set(r.parent, (confirmedUnder.get(r.parent) || 0) + 1);
  }
  const parents = new Set([...drafts.map((r) => r.parent),
    ...[...confirmedUnder].filter(([, n]) => n > 1).map(([p]) => p)]);
  const siblings = live.filter((r) => parents.has(r.parent));
  if (siblings.length < 2) {
    return [];
  }
  const ids = siblings.map((r) => r.id);
  const confirmedIds = siblings.filter((r) => r.status === CONFIRMED
    && confirmedUnder.get(r.parent) > 1).map((r) => r.id);
  const [
    { results: yes }, { results: asked }, { results: due }, { results: centres }, space,
    { results: pairs },
  ] = await Promise.all([
    env.DB.prepare(`SELECT area, thread FROM thread_areas
      WHERE area IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all(),
    env.DB.prepare(`SELECT j.key AS path, COUNT(*) AS n FROM labels l, json_each(l.subtopics) j
      WHERE l.subtopics IS NOT NULL AND j.key IN (SELECT value FROM json_each(?)) GROUP BY j.key`)
      .bind(JSON.stringify(ids)).all(),
    env.DB.prepare(`SELECT area, COUNT(*) AS n FROM thread_areas
      WHERE area IN (SELECT value FROM json_each(?)) GROUP BY area`)
      .bind(JSON.stringify([...parents])).all(),
    env.DB.prepare(`SELECT path, centre FROM topic_centres WHERE removed_at IS NULL
      AND path IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all(),
    env.DB.prepare(`SELECT r.mean FROM topic_reconciles r JOIN topic_maps m ON m.id = r.map
      WHERE m.reconciled_at IS NOT NULL ORDER BY m.built_at DESC, m.id DESC LIMIT 1`).first(),
    // Of each two confirmed topics, the threads Clef asked both: the yes-threads of each, of both.
    confirmedIds.length > 1 ? env.DB.prepare(`WITH k AS (SELECT l.thread, j.key AS path
        FROM labels l, json_each(l.subtopics) j
        WHERE l.subtopics IS NOT NULL AND j.key IN (SELECT value FROM json_each(?1))),
      y AS (SELECT k.thread, k.path, EXISTS (SELECT 1 FROM thread_areas t
        WHERE t.thread = k.thread AND t.area = k.path) AS yes FROM k)
      SELECT a.path AS a, b.path AS b, SUM(a.yes) AS na, SUM(b.yes) AS nb,
        SUM(a.yes AND b.yes) AS shared
      FROM y a JOIN y b ON b.thread = a.thread AND a.path < b.path GROUP BY a.path, b.path`)
      .bind(JSON.stringify(confirmedIds)).all() : { results: [] },
  ]).catch(() => [
    { results: [] }, { results: [] }, { results: [] }, { results: [] }, null, { results: [] },
  ]);
  const yesOf = new Map();
  for (const r of yes || []) {
    (yesOf.get(r.area) || yesOf.set(r.area, new Set()).get(r.area)).add(r.thread);
  }
  const askedOf = new Map((asked || []).map((r) => [r.path, Number(r.n)]));
  const dueOf = new Map((due || []).map((r) => [r.area, Number(r.n)]));
  const centreOf = new Map((centres || []).map((r) => [r.path, unpack(r.centre)]));
  const pairOf = new Map((pairs || []).map((r) => [`${r.a}\u0000${r.b}`, r]));
  const mean = unpack(space?.mean);
  const answered = (r) => (dueOf.get(r.parent) || 0) > 0
    && (askedOf.get(r.id) || 0) >= ANSWERED * dueOf.get(r.parent);
  const byCentre = (a, b) => {
    if (!centreOf.get(a.id) || !centreOf.get(b.id)) {
      return null;
    }
    const score = centreSim(centreOf.get(a.id), centreOf.get(b.id), mean);
    return score >= CENTRE_MATCH ? { by: 'centre', score } : null;
  };
  // Two confirmed topics: the smaller's share of the threads Clef asked both, else their centres.
  const confirmedPair = (a, b) => {
    const [x, y] = a.id < b.id ? [a, b] : [b, a];
    const p = pairOf.get(`${x.id}\u0000${y.id}`);
    const smaller = p ? Math.min(Number(p.na), Number(p.nb)) : 0;
    if (smaller >= SHARED_MIN) {
      const score = Number(p.shared) / smaller;
      return score >= SHARED_MATCH ? { by: 'shared', score } : null;
    }
    return byCentre(a, b);
  };
  const size = (r) => (yesOf.get(r.id) || new Set()).size;
  const out = [];
  const add = (a, b, m) => {
    // Into the confirmed one, else into the bigger (by path, as two runs would agree).
    const intoB = (b.status === CONFIRMED && a.status !== CONFIRMED)
      || (a.status === b.status && (size(b) > size(a) || (size(b) === size(a) && b.id < a.id)));
    const [from, into] = intoB ? [a, b] : [b, a];
    if (!out.some((x) => x.from === from.id && x.into === into.id)) {
      out.push({
        from: from.id,
        into: into.id,
        by: m.by,
        score: Math.round(m.score * 100) / 100,
        fromTeam: from.team,
        intoTeam: into.team,
      });
    }
  };
  for (const a of drafts) {
    let best = null;
    for (const b of siblings) {
      if (b.id !== a.id && b.parent === a.parent) {
        let m = null;
        if (answered(a) && answered(b)) {
          const score = jaccard(yesOf.get(a.id) || new Set(), yesOf.get(b.id) || new Set());
          m = score >= MATCH ? { by: 'answers', score } : null;
        } else {
          m = byCentre(a, b);
        }
        if (m && (!best || m.score > best.score)) {
          best = { ...m, other: b };
        }
      }
    }
    if (best) {
      add(a, best.other, best);
    }
  }
  const confirmed = siblings.filter((r) => r.status === CONFIRMED);
  for (const a of confirmed) {
    for (const b of confirmed) {
      if (a.id < b.id && a.parent === b.parent) {
        const m = confirmedPair(a, b);
        if (m) {
          add(a, b, m);
        }
      }
    }
  }
  return out.sort((x, y) => y.score - x.score || x.from.localeCompare(y.from));
}

/** What a proposal's catalog entry is: its D1 row (the admin team's first), its teams' catalogs. */
async function techOf(env, ids) {
  if (!ids.length) {
    return new Map();
  }
  const { results } = await env.DB.prepare(`SELECT team, tech, name, product, path FROM tech_stack
    WHERE tech IN (SELECT value FROM json_each(?)) ORDER BY team = 'admin' DESC, team`)
    .bind(JSON.stringify(ids)).all().catch(() => ({ results: [] }));
  const out = new Map();
  for (const r of results || []) {
    const had = out.get(r.tech) || {
      tech: r.tech, name: r.name || r.tech, product: r.product || null, teams: [],
    };
    if (r.path) {
      had.teams.push(r.team);
    }
    out.set(r.tech, had);
  }
  return out;
}

/**
 * GET /api/topics/proposed: the Topics page's New and proposed, as `me` may see it:
 * - `drafts`: every draft path once (its row's file, and the teams that have one), whose (`by`:
 *   `inbox` for the cron's, else a person's), with its threads and customers (Clef's answers),
 *   Clef's check of the cron's (`check`: `{ own, others, pass }`), the agent's review (`review`),
 *   what the map that matched it last counted (`found`), the split it is a part of (`split`), and
 *   examples;
 * - `splits`: the paths a reconciled map split, each with its parts: drafts (by path) and the
 *   parts not written yet (`{ state, threads, customers, name? }`);
 * - `features`: the catalog's proposals (stage 4's one product's cluster, `kind: product`, and
 *   stage 6's parts of a technology, `kind: feature`), each with its technology, the catalog teams
 *   whose agent is asked, its counts and examples; written nowhere;
 * - `merges`: mergeSuggestions (of drafts, and of two confirmed topics, either team's);
 * - `balance`: the balance engine's proposals (src/topicbalance.js `balanceProposals`), each
 *   named; a merge that `merges` suggests already is left to it. Counts and paths only.
 * Each item with its `decision` (`decisionOf`), of `prepared`, the agent's prepared changes by
 * `decisionKey` (src/topicdecisions.js `preparedDecisions`). No thread of an individual channel
 * the viewer does not work is named; such are `unseen`.
 */
export async function proposedTopics(env, me, { prepared = new Map() } = {}) {
  const decide = (kind, item) => ({
    ...item,
    decision: decisionOf(kind, item, { prepared: prepared.get(decisionKey(kind, item)) }),
  });
  const [rows, found, reviewed, { results: checks }, { results: parts }, { results: splits },
    { results: pending }, { results: catalog }, { results: written }] = await Promise.all([
    treeRows(env),
    foundTopics(env),
    reviewedTopics(env),
    env.DB.prepare('SELECT path, own, others, pass, at FROM topic_checks').all()
      .catch(() => ({ results: [] })),
    env.DB.prepare(`SELECT path, split, MIN(done_at) AS at FROM topic_writes
      WHERE split IS NOT NULL AND action = 'draft' AND done_at IS NOT NULL GROUP BY path, split`).all()
      .catch(() => ({ results: [] })),
    // The newest split of each path a reconciled map split (`k`), of the kept maps.
    env.DB.prepare(`SELECT s.map, s.path, s.threads, s.customers, s.why, s.k, s.found_at
      FROM topic_splits s WHERE s.kind = 'topic' AND s.k IS NOT NULL AND s.map = (SELECT MAX(x.map)
        FROM topic_splits x WHERE x.kind = 'topic' AND x.path = s.path AND x.k IS NOT NULL)`).all()
      .catch(() => ({ results: [] })),
    env.DB.prepare(`SELECT map, cluster, area, threads, customers, name, what, path, state, outcome
      FROM topic_candidates WHERE kind = 'split' AND state NOT IN ('written', 'matched')`).all()
      .catch(() => ({ results: [] })),
    // The catalog's, of the newest map that proposed any: two maps in a row (`proposed`).
    env.DB.prepare(`SELECT map, cluster, area, kind, target, threads, customers, found_at
      FROM topic_candidates WHERE kind IN (SELECT value FROM json_each(?)) AND state = 'proposed'
        AND map = (SELECT MAX(map) FROM topic_candidates WHERE kind IN (SELECT value FROM json_each(?))
          AND state = 'proposed')
      ORDER BY customers DESC, cluster`)
      .bind(JSON.stringify(CATALOG_KINDS), JSON.stringify(CATALOG_KINDS)).all()
      .catch(() => ({ results: [] })),
    // The drafts the cron wrote, where they are now: the inbox's find, whoever changed it since.
    env.DB.prepare(INBOX_WRITTEN).all().catch(() => ({ results: [] })),
  ]);
  const { results: files } = await env.DB.prepare(`SELECT team, id FROM areas
    WHERE status = 'draft' ORDER BY id, team = 'admin' DESC, team`).all().catch(() => ({ results: [] }));
  const teamsOfPath = new Map();
  for (const f of files || []) {
    (teamsOfPath.get(f.id) || teamsOfPath.set(f.id, []).get(f.id)).push(f.team);
  }
  const checkOf = new Map((checks || []).map((c) => [c.path, {
    own: c.own, others: c.others, pass: Boolean(c.pass), at: c.at,
  }]));
  const splitOf = new Map((parts || []).map((p) => [p.path, p.split]));
  const draftRows = [...rows.values()].filter((r) => r.status === 'draft' && r.depth > 1);
  const [merges, balanced] = await Promise.all([
    mergeSuggestions(env, rows), balanceProposals(env),
  ]);
  const groups = [
    ...new Set([...draftRows.map((r) => r.id), ...(splits || []).map((s) => s.path),
      ...merges.flatMap((m) => [m.from, m.into])]),
  ].map((id) => ({ id }));
  const featureKey = (c) => `${c.kind}:${c.map}:${c.cluster}`;
  const features = catalog || [];
  for (const c of features) {
    groups.push({ id: featureKey(c), keys: parse(c.threads, []) });
  }
  const ex = await examplesOf(env, me, groups);
  const counts = (id) => {
    const e = ex.get(id) || {
      threads: 0, customers: 0, examples: [], unseen: 0,
    };
    return {
      threads: e.threads, customers: e.customers, examples: e.examples, unseen: e.unseen,
    };
  };
  const inbox = new Set((written || []).map((w) => `${w.team}\u0000${w.path}`));
  const drafts = draftRows.map((r) => {
    const teams = teamsOfPath.get(r.id) || [r.team];
    const key = `${r.team}\u0000${r.id}`;
    const review = reviewed.get(key);
    const { found: moved, ...rv } = review || {};
    const check = checkOf.get(r.id) || (rv.from && checkOf.get(rv.from)) || null;
    return {
      id: r.id,
      team: r.team,
      teams,
      name: r.name,
      what: r.what,
      parent: r.parent,
      depth: r.depth,
      // Whose find it is (the cron's write, wherever it went), apart from who changed it last.
      by: inbox.has(key) ? 'inbox' : 'person',
      ...(r.by && r.by !== BY ? { who: r.by } : {}),
      at: r.at,
      ...(found.get(key) || moved ? { found: found.get(key) || moved } : {}),
      ...(review ? { review: rv } : {}),
      ...(check ? { check } : {}),
      ...(splitOf.has(r.id) ? { split: splitOf.get(r.id) } : {}),
      ...counts(r.id),
    };
  });
  const tech = await techOf(env, [...new Set(features.map((c) => String(c.target || '').replace(/^tech:/, '')))]);
  // Who wrote a person's draft, by name (an internal user's page: Adobe's people only).
  const emails = [...new Set(drafts.filter((d) => d.who).map((d) => d.who))];
  const { results: people } = emails.length ? await env.DB.prepare(`SELECT email, name FROM people
    WHERE email IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(emails)).all()
    .catch(() => ({ results: [] })) : { results: [] };
  const nameOf = new Map((people || []).map((p) => [p.email, p.name]));
  for (const d of drafts) {
    if (d.who) {
      d.who = nameOf.get(d.who) || d.who;
    }
  }
  return {
    drafts: drafts.map((d) => decide('draft', d)),
    splits: (splits || []).filter((s) => rows.has(s.path)).map((s) => decide('split', {
      path: s.path,
      name: rows.get(s.path).name,
      map: s.map,
      why: splitReasons(s.why),
      k: s.k,
      at: s.found_at,
      // The parts written: the drafts under it whose write says so.
      drafts: drafts.filter((d) => d.split === s.path).map((d) => d.id),
      // The parts not written (yet): named or not, waiting, later, or no more.
      parts: (pending || []).filter((p) => p.area === s.path && p.map === s.map).map((p) => ({
        cluster: p.cluster,
        threads: parse(p.threads, []).length,
        customers: Number(p.customers) || 0,
        state: p.state,
        ...(p.name ? { name: p.name, what: p.what } : {}),
        ...(p.outcome ? { outcome: p.outcome } : {}),
      })),
      ...counts(s.path),
    })),
    features: features.map((c) => {
      const id = String(c.target || '').replace(/^tech:/, '');
      const t = tech.get(id) || {
        tech: id, name: id, product: null, teams: [],
      };
      const e = counts(featureKey(c));
      return decide('catalog', {
        key: featureKey(c),
        kind: c.kind,
        tech: id,
        name: t.name,
        product: t.product,
        teams: t.teams,
        area: c.area || null,
        at: c.found_at,
        ...e,
        // Of its threads as the map found them, not Clef's answers: a proposal has no question.
        threads: parse(c.threads, []).length,
        customers: Number(c.customers) || e.customers,
      });
    }),
    merges: merges.map((m) => decide('merge', m)),
    balance: balanced.filter((b) => b.kind !== 'merge' || !merges.some((m) => (
      [m.from, m.into].sort().join('+') === [...b.from, b.into].sort().join('+'))))
      .map((b) => decide('balance', { ...b, name: rows.get(b.path)?.name || b.path })),
  };
}

// ---- the trends' marks --------------------------------------------------------------------------

/**
 * The moments the taxonomy changed, for the trends' marks (src/trends.js `trendsData` `events`):
 * `[{ at, kind, path?, team?, other? }]`, `kind` one of
 * - `born` (a draft the cron wrote: `topic_writes`) and `confirmed` (`confirmed_at`: it counts from
 *   then), `split` (a part of it written), `merged` (a path of its parent put into it) or `moved`
 *   (from another parent), both of `topic_moves` at when the file that took it in was changed,
 *   `retired` and `dismissed` (its status, at its file's change);
 * - `catalog` and `areas`: a team's compile that changed what Clef is asked (`taxonomy_changes`;
 *   its first row is where the log begins, no change).
 * Paths and teams only: what a file says, never a thread's.
 */
export async function taxonomyEvents(env, since = '') {
  const [rows, { results: writes }, { results: moves }, { results: changes }] = await Promise.all([
    treeRows(env),
    env.DB.prepare(`SELECT path, action, split, done_at FROM topic_writes
      WHERE done_at IS NOT NULL AND done_at >= ?`).bind(since).all().catch(() => ({ results: [] })),
    env.DB.prepare('SELECT DISTINCT old, topic FROM topic_moves').all().catch(() => ({ results: [] })),
    env.DB.prepare('SELECT id, team, at, tech, areas FROM taxonomy_changes ORDER BY team, id').all()
      .catch(() => ({ results: [] })),
  ]);
  const out = [];
  const add = (e) => {
    if (e.at && e.at >= since) {
      out.push(e);
    }
  };
  for (const w of writes || []) {
    if (w.action === 'draft') {
      add({ at: w.done_at, kind: 'born', path: w.path });
      if (w.split) {
        add({
          at: w.done_at, kind: 'split', path: w.split, other: w.path,
        });
      }
    }
  }
  for (const r of rows.values()) {
    if (r.confirmedAt) {
      add({ at: r.confirmedAt, kind: 'confirmed', path: r.id });
    }
    if (['retired', 'dismissed'].includes(r.status)) {
      add({ at: r.at, kind: r.status, path: r.id });
    }
  }
  for (const m of moves || []) {
    const into = rows.get(m.topic);
    if (into && m.old !== m.topic) {
      add({
        at: into.at,
        kind: parentOf(m.old) === into.parent ? 'merged' : 'moved',
        path: m.topic,
        other: m.old,
      });
    }
  }
  let last = null;
  for (const c of changes || []) {
    if (last && last.team === c.team) {
      if (c.tech !== last.tech) {
        add({ at: c.at, kind: 'catalog', team: c.team });
      }
      if (c.areas !== last.areas) {
        add({ at: c.at, kind: 'areas', team: c.team });
      }
    }
    last = c;
  }
  return out.sort((a, b) => a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind));
}

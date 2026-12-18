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
 * Splitting (docs/ARCHITECTURE.md, "Labels and facts"; docs/STATE-MACHINES.md, "Topic splits";
 * docs/models/TopicSplit.tla). After a map's reconcile (src/topicdrafts.js), in a queue job of its
 * own, of the map read back with its threads' vectors (`splitStored`, src/topicrebuild.js):
 *
 * 1. Each confirmed area and topic (a part, at the third level, has no level under it) whose
 *    threads of the last SPLIT_WEEKS weeks (Clef's answers by path, `thread_areas`, of the map's
 *    threads) are more than SPLIT_SHARE of its parent's, or more than SPLIT_THREADS, or whose
 *    cohesion is below SPLIT_COHESION, or that a cluster of the map is mostly inside (the
 *    reconcile's COVERED), has them clustered into MAX_PARTS down to MIN_PARTS parts, SPLIT_SEEDS
 *    seeds each (`splitParts`): the first number of parts every seed finds (SAME), apart
 *    (APART), of MIN_PART threads and MIN_CUSTOMERS customers each, and none one customer's.
 *    The same runs over the technologies (`thread_tech.about`) of the catalog's Products and
 *    Features.
 * 2. Each part is matched against the files under its path, as the reconcile matches a cluster
 *    (`matchCluster`, dismissed files too): a match updates that path's centre, never its file.
 *    A part that matches none, and was a part of the path's split of the map before too (MATCH),
 *    is a candidate (`topic_candidates`, kind `split`, its path the topic's), named, checked and
 *    written by stage 4's writer, under the same DRAFTS_PER_MAP, of which a map's splits take
 *    half at most (SPLIT_PARTS). A technology's parts are proposed Features (kind `feature`),
 *    never written: the catalog has no drafts.
 * 3. A path is not split again while a split of it is open (`OPEN_SPLIT`: a part of an earlier
 *    map's that may still be written, a write of one under way, or one that is a draft), nor
 *    after a person dismissed its split (`DISMISSED_SPLIT`: a part dismissed, and none
 *    confirmed). Both are decided in the batch that writes the candidates, not from a read
 *    before it, so two runs at once split a path once.
 *
 * A split adds parts and moves nothing: a follow of the topic covers them (src/areas.js
 * `catchesTopic`), Clef asks them as drafts in calls of their own, of the topic's threads only,
 * and stage 2's backfill asks them of the threads from before, under its daily cap.
 */

import { concentration, kmeans, vectorsOf } from './topicmap.js';
import {
  ANSWERED, centreSim, centreStatement, CHECK_THREADS, DRAFTS_PER_MAP, filesOf, jaccard, MATCH,
  matchCluster, MIN_CUSTOMERS, previousOf,
} from './topicdrafts.js';
import { CONFIRMED, MAX_DEPTH, TOPIC_ROWS } from './areas.js';
import { DRAFT } from './topicconfirm.js';
import { uncoveredFor } from './topiccoverage.js';
import { packVectors } from './trends.js';

/**
 * A path is split when it has more than this share of its parent's threads (an area: of all the
 * map's): a topic with two of the MAX_AREA_TOPICS (8) clusters the map finds in an area.
 */
export const SPLIT_SHARE = 0.25;
/**
 * ... or more than this many threads of the last SPLIT_WEEKS weeks: more than three a working
 * day, more than a team that follows it reads.
 */
export const SPLIT_THREADS = 400;
/**
 * ... or its threads are this near their centre or less, on average (cosine, in the map's space):
 * the least cohesive cluster of December's map was at 0.33, the areas at 0.17 to 0.42.
 */
export const SPLIT_COHESION = 0.2;
/** The weeks a path's threads are counted and split over. */
export const SPLIT_WEEKS = 26;
/** The parts are tried with this many seeds, and are a split only when every seed finds them. */
export const SPLIT_SEEDS = 5;
/** The fewest and the most parts. */
export const MIN_PARTS = 2;
export const MAX_PARTS = 4;
/** A seed finds a part when one of its parts has this Jaccard with it, or more. */
export const SAME = 0.8;
/** A part has this many threads at least: about one a week. */
export const MIN_PART = 24;
/**
 * Two parts' centres are this near or nearer (cosine, the map's mean taken away, as the
 * reconcile compares them): no two clusters of an area of December's map were nearer than 0.67.
 */
export const APART = 0.7;
/**
 * The parts that are candidates a map, at most (but those of one path, however many): half of
 * the drafts the cron writes of a map (DRAFTS_PER_MAP), so that a map's splits leave the other
 * half to its new clusters. The areas with the most threads left uncovered first (a topic's parts
 * cover none more: src/topiccoverage.js), then the paths with the most threads; the others wait
 * for a map.
 */
export const SPLIT_PARTS = DRAFTS_PER_MAP / 2;
/**
 * A write of a part (`topic_writes`, its `split` the path) keeps the split open this long at least,
 * done or not: a run that died after its push has it compiled by the cron long before.
 */
export const OPEN_MS = 86400000;
/** Kinds of `topic_candidates`: a part of a topic's split, a Feature a technology's proposes. */
export const SPLIT = 'split';
export const FEATURE = 'feature';
/** States of a part that may still be written. */
const PENDING = ['new', 'named', 'checked', 'writing'];

const WEEK_MS = 7 * 86400000;

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) {
    s += a[i] * b[i];
  }
  return s;
}

/** The unit mean of vectors `vs`. */
function unitMean(vs) {
  const m = new Float64Array(vs[0].length);
  for (const v of vs) {
    for (let d = 0; d < m.length; d += 1) {
      m[d] += v[d];
    }
  }
  const n = Math.sqrt(dot(m, m)) || 1;
  return m.map((x) => x / n);
}

/** The mean of vectors `vs`, as they are. */
export function meanOf(vs) {
  const m = new Float32Array(vs[0].length);
  for (const v of vs) {
    for (let d = 0; d < m.length; d += 1) {
      m[d] += v[d] / vs.length;
    }
  }
  return m;
}

/** `v` with `mean` taken away, of unit length. */
export function centredUnit(v, mean) {
  const x = Float32Array.from(v, (y, i) => y - (mean ? mean[i] : 0));
  const n = Math.sqrt(dot(x, x)) || 1;
  return x.map((y) => y / n);
}

/** Every order of 0 … k - 1. */
function orders(k) {
  if (k <= 1) {
    return [[0]];
  }
  return orders(k - 1).flatMap((o) => Array.from({ length: k }, (_, i) => [
    ...o.slice(0, i), k - 1, ...o.slice(i),
  ]));
}

/** The most frequent of `values` (the first of them on a tie), or null. */
function most(values) {
  const n = new Map();
  for (const v of values) {
    if (v) {
      n.set(v, (n.get(v) || 0) + 1);
    }
  }
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

const round = (x) => (typeof x === 'number' ? Math.round(x * 1000) / 1000 : x);

/**
 * How alike two clusterings of the same threads into `k` parts are (`a`, `b`: a part per
 * thread): the parts of `b` matched to those of `a` the way that agrees best, and the least
 * Jaccard of a matched pair.
 */
export function agreement(a, b, k) {
  const sets = (labels) => Array.from({ length: k }, (_, j) => new Set(
    labels.flatMap((l, i) => (l === j ? [i] : [])),
  ));
  const A = sets(a);
  const B = sets(b);
  const J = A.map((x) => B.map((y) => jaccard(x, y)));
  let best = -1;
  for (const o of orders(k)) {
    best = Math.max(best, Math.min(...o.map((j, i) => J[i][j])));
  }
  return best;
}

/** The mean cosine of the unit vectors `X[i]` of `idx` to their unit mean. */
export function cohesionOf(X, idx) {
  if (!idx.length) {
    return 0;
  }
  const c = unitMean(idx.map((i) => X[i]));
  return idx.reduce((s, i) => s + dot(X[i], c), 0) / idx.length;
}

/**
 * Why a path of `n` threads (`parent` its parent's, `cohesion` theirs, `covered` whether a cluster
 * of the map is mostly inside it) is split: `{ n, share, cohesion, why }`, `why` the reasons
 * (`share`, `threads`, `cohesion`, `covered`), none for one too small for MIN_PARTS parts.
 * `lean` multiplies SPLIT_SHARE and SPLIT_THREADS: the balance's pressure of a topic's siblings
 * (src/topicbalance.js `leanOf`: below 1 among fewer than twelve, above among more).
 */
export function splitReasons({
  n, parent, cohesion, covered = false, lean = 1,
}) {
  const share = parent ? n / parent : 0;
  const why = [];
  if (n >= MIN_PARTS * MIN_PART) {
    if (share > SPLIT_SHARE * lean) {
      why.push('share');
    }
    if (n > SPLIT_THREADS * lean) {
      why.push('threads');
    }
    if (cohesion < SPLIT_COHESION) {
      why.push('cohesion');
    }
    if (covered) {
      why.push('covered');
    }
  }
  return {
    n, share, cohesion, why,
  };
}

/**
 * The parts of the threads `idx` (indexes into `X`, the map's unit vectors with its mean taken
 * away): k-means into `k` from MAX_PARTS down to MIN_PARTS, SPLIT_SEEDS seeds each, the first
 * `k` whose parts every seed finds (SAME, against the first seed's), whose centres are apart
 * (APART, in `raw` with `mean` taken away, as the reconcile compares them; else in `X`), each of
 * MIN_PART threads and MIN_CUSTOMERS customers (`orgs`, a customer per index or null) or more, and
 * none one customer's (src/topicmap.js `areaTopics`' rule, against the path's own shares).
 * `{ k, parts, agree, apart, tried }`: `parts` `[{ members, customers }]` of the first seed, the
 * biggest first, each the most typical first; `agree` the least Jaccard of a seed's part with the
 * first's (the first below SAME, where one is: the seeds after it are not run); `k` null and no
 * parts when no `k` holds; `tried` what each `k` did, `[{ k, agree, apart, outcome }]`.
 */
export function splitParts(X, idx, {
  orgs = [], raw = null, mean = null, seeds = SPLIT_SEEDS, max = MAX_PARTS, min = MIN_PARTS,
} = {}) {
  const tried = [];
  const sub = idx.map((i) => X[i]);
  const values = orgs.map((o) => (o ? [o] : []));
  const base = new Map();
  for (const i of idx) {
    if (orgs[i]) {
      base.set(orgs[i], (base.get(orgs[i]) || 0) + 1 / idx.length);
    }
  }
  for (let k = Math.min(max, Math.floor(idx.length / MIN_PART)); k >= min; k -= 1) {
    // The seeds after the first, until one finds other parts: then the others cannot help.
    const runs = [kmeans(sub, k, { seed: 1 }).labels];
    let agree = 1;
    for (let s = 2; s <= seeds && agree >= SAME; s += 1) {
      agree = Math.min(agree, agreement(runs[0], kmeans(sub, k, { seed: s }).labels, k));
    }
    const members = Array.from({ length: k }, (_, j) => idx.filter((_, n) => runs[0][n] === j));
    const centres = members.map((m) => (m.length ? unitMean(m.map((i) => X[i])) : null));
    const rawCentres = raw && members.map((m) => (m.length ? meanOf(m.map((i) => raw[i])) : null));
    let apart = -1;
    for (let a = 0; a < k; a += 1) {
      for (let b = a + 1; b < k; b += 1) {
        if (centres[a] && centres[b]) {
          apart = Math.max(apart, rawCentres ? centreSim(rawCentres[a], rawCentres[b], mean)
            : dot(centres[a], centres[b]));
        }
      }
    }
    const customers = members.map((m) => new Set(m.map((i) => orgs[i]).filter(Boolean)).size);
    let outcome = null;
    if (agree < SAME) {
      outcome = 'unstable';
    } else if (members.some((m) => m.length < MIN_PART)) {
      outcome = 'small part';
    } else if (apart >= APART) {
      outcome = 'parts alike';
    } else if (customers.some((c) => c < MIN_CUSTOMERS)) {
      outcome = 'one customer';
    } else if (members.some((m) => concentration(m, values, base) !== null)) {
      outcome = 'one customer\'s';
    }
    tried.push({
      k, agree: round(agree), apart: round(apart), outcome,
    });
    if (!outcome) {
      const parts = members.map((m, j) => ({
        members: [...m].sort((x, y) => dot(X[y], centres[j]) - dot(X[x], centres[j]) || x - y),
        customers: customers[j],
      })).sort((x, y) => y.members.length - x.members.length);
      return {
        k, parts, agree, apart, tried,
      };
    }
  }
  return {
    k: null, parts: [], agree: null, apart: null, tried,
  };
}

/** Whether a thread whose last message was at `last` is of the last SPLIT_WEEKS weeks at `now`. */
export const recent = (last, now) => Boolean(last)
  && Date.parse(last) >= now.getTime() - SPLIT_WEEKS * WEEK_MS;

/**
 * The splits of a map, without D1:
 * - `threads`: key → `{ org, team, area, vector, last }`, the map's (`vector` as stored, `area`
 *   the map's likeliest of it);
 * - `mean`: the map's mean of the vectors as stored;
 * - `members`: path or technology → the keys of its threads (Clef's answers);
 * - `paths`: `[{ path, kind, parent, lean? }]`, `kind` topic (an area or a topic) or tech, `parent`
 *   the path whose threads its share is of (null: all the map's), `lean` splitReasons';
 * - `covered`: the paths a cluster of the map is mostly inside;
 * - `files`: the topic files, as src/topicdrafts.js `matchCluster` reads them;
 * - `previous`: path → the parts of its split of the map before (key lists), `common` the keys
 *   both maps have.
 * Each path's threads are those of the last SPLIT_WEEKS weeks (`now`). `[{ path, kind, n, share,
 * cohesion, why, customers, k, agree, apart, tried, parts }]` for each path with reasons
 * (splitReasons), `parts` `[{ keys, customers, centre, team, area, others, match, again }]`:
 * `centre` the mean of its vectors as stored, `team` and `area` most of its threads', `others`
 * CHECK_THREADS of the path's other threads (Clef's check), spread over how near they are to it,
 * `match` the file it is (matchCluster) or null, `again` whether it was a part before too.
 */
export function planSplits({
  threads, mean = null, members, paths, covered = new Set(), files = [], previous = new Map(),
  common = null, now = new Date(), seeds = SPLIT_SEEDS,
}) {
  const keys = [...threads.keys()].filter((k) => threads.get(k).vector
    && recent(threads.get(k).last, now));
  const index = new Map(keys.map((k, i) => [k, i]));
  const X = [];
  const raw = keys.map((k) => threads.get(k).vector);
  const orgs = keys.map((k) => threads.get(k).org || null);
  const idxOf = (path) => [...(members.get(path) || [])].map((k) => index.get(k))
    .filter((i) => i !== undefined).sort((a, b) => a - b);
  const vectorOf = (k) => threads.get(k)?.vector || null;
  const out = [];
  for (const p of paths) {
    const idx = idxOf(p.path);
    for (const i of idx) {
      X[i] = X[i] || centredUnit(raw[i], mean);
    }
    const reasons = splitReasons({
      n: idx.length,
      parent: p.parent ? idxOf(p.parent).length : keys.length,
      cohesion: cohesionOf(X, idx),
      covered: covered.has(p.path),
      lean: p.lean ?? 1,
    });
    if (reasons.why.length) {
      const got = splitParts(X, idx, {
        orgs, raw, mean, seeds,
      });
      const before = previous.get(p.path) || [];
      out.push({
        path: p.path,
        kind: p.kind,
        ...reasons,
        customers: new Set(idx.map((i) => orgs[i]).filter(Boolean)).size,
        k: got.k,
        agree: got.agree,
        apart: got.apart,
        tried: got.tried,
        parts: got.parts.map((part) => {
          const partKeys = part.members.map((i) => keys[i]);
          const centre = meanOf(part.members.map((i) => raw[i]));
          const inIt = new Set(part.members);
          const near = idx.filter((i) => !inIt.has(i))
            .map((i) => [keys[i], centreSim(raw[i], centre, mean)])
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
          const step = near.length / CHECK_THREADS;
          const others = near.length <= CHECK_THREADS ? near.map(([k]) => k)
            : Array.from({ length: CHECK_THREADS }, (_, j) => near[Math.floor(j * step)][0]);
          return {
            keys: partKeys,
            customers: part.customers,
            centre,
            team: most(partKeys.map((k) => threads.get(k)?.team)),
            area: most(partKeys.map((k) => threads.get(k)?.area)),
            others,
            match: p.kind === 'topic' ? matchCluster({ area: p.path, keys: partKeys, centre }, files, {
              mean, vectorOf,
            }) : null,
            again: before.some((b) => jaccard(partKeys, b, common) >= MATCH),
          };
        }),
      });
    }
  }
  return out;
}

// ---- in D1 --------------------------------------------------------------------------------

/**
 * SQL: a split of path `path` is open, as map `map` sees it at `since` (OPEN_MS ago). A part of
 * another map's split may still be written (a run that read that map as the newest writes it),
 * a part's write is recorded since `since` (under way, or a run that died after its push), or a
 * part is a draft.
 */
export const OPEN_SPLIT = (path, map, since) => `(EXISTS (SELECT 1 FROM topic_candidates c
      WHERE c.kind = '${SPLIT}' AND c.area = ${path} AND c.map != ${map}
        AND c.state IN (${PENDING.map((x) => `'${x}'`).join(', ')}))
    OR EXISTS (SELECT 1 FROM topic_writes w WHERE w.split = ${path} AND w.action = 'draft'
      AND (w.at >= ${since} OR EXISTS (SELECT 1 FROM areas a WHERE a.id = w.path
        AND a.status = '${DRAFT}'))))`;

/** SQL: a person dismissed the split of path `path`: a part of it, and confirmed none. */
export const DISMISSED_SPLIT = (path) => `(EXISTS (SELECT 1 FROM topic_writes w
      JOIN areas a ON a.id = w.path WHERE w.split = ${path} AND w.action = 'draft'
        AND a.status = 'dismissed')
    AND NOT EXISTS (SELECT 1 FROM topic_writes w JOIN areas a ON a.id = w.path
      WHERE w.split = ${path} AND w.action = 'draft' AND a.status IN ('${CONFIRMED}', 'retired')))`;

const pack = (v) => (v ? packVectors([v]) : null);
const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * What the splits of map `built` read: the paths that may be split (confirmed and on, under a
 * confirmed parent or none, above the third level; a topic once Clef asked it on ANSWERED of
 * its parent's threads) and the catalog's Products and Features, their threads, the files, and
 * the parts of the map before.
 */
async function splitInput(env, built, keys) {
  const list = JSON.stringify(keys);
  const [{ results: rows }, { results: tech }, { results: areaRows }, { results: techRows },
    files, previous] = await Promise.all([
    env.DB.prepare(`SELECT id, parent, depth, status, enabled FROM (${TOPIC_ROWS})`).all(),
    env.DB.prepare(`SELECT DISTINCT tech FROM tech_stack WHERE enabled = 1
      AND kind IN ('Product', 'Feature')`).all(),
    env.DB.prepare(`SELECT a.area, a.thread FROM thread_areas a JOIN json_each(?1) k
      ON k.value = a.thread`).bind(list).all(),
    env.DB.prepare(`SELECT g.tech, g.thread FROM thread_tech g JOIN json_each(?1) k
      ON k.value = g.thread WHERE g.about IS NOT NULL`).bind(list).all(),
    filesOf(env, keys),
    previousOf(env, built.id),
  ]);
  const confirmed = new Set((rows || []).filter((r) => (r.status || CONFIRMED) === CONFIRMED
    && Number(r.enabled) !== 0).map((r) => r.id));
  // A topic's confirmed siblings, itself too: what the balance's pressure of its level counts.
  const siblings = new Map();
  for (const r of (rows || []).filter((x) => confirmed.has(x.id) && x.parent)) {
    siblings.set(r.parent, (siblings.get(r.parent) || 0) + 1);
  }
  const fileOf = new Map(files.map((f) => [f.path, f]));
  const answered = (id) => {
    const f = fileOf.get(id);
    return !id.includes('/') || Boolean(f && f.due > 0 && f.asked >= ANSWERED * f.due);
  };
  const members = new Map();
  const add = (path, k) => members.set(path, (members.get(path) || new Set()).add(k));
  for (const r of areaRows || []) {
    add(r.area, r.thread);
  }
  for (const r of techRows || []) {
    add(`tech:${r.tech}`, r.thread);
  }
  const paths = [
    ...(rows || []).filter((r) => confirmed.has(r.id) && Number(r.depth || 1) < MAX_DEPTH
      && (!r.parent || confirmed.has(r.parent)) && answered(r.id))
      .map((r) => ({
        path: r.id,
        kind: 'topic',
        parent: r.parent || null,
        ...(r.parent ? { siblings: siblings.get(r.parent) || 1 } : {}),
      })),
    ...(tech || []).map((r) => ({ path: `tech:${r.tech}`, kind: 'tech', parent: null })),
  ].sort((a, b) => a.path.localeCompare(b.path));
  const { results: before } = previous.id ? await env.DB.prepare(`SELECT kind, target, threads
    FROM topic_candidates WHERE map = ? AND kind IN ('${SPLIT}', '${FEATURE}')`)
    .bind(previous.id).all() : { results: [] };
  const prev = new Map();
  for (const r of before || []) {
    const path = r.kind === FEATURE ? `tech:${r.target}` : r.target;
    prev.set(path, [...(prev.get(path) || []), parse(r.threads, [])]);
  }
  return {
    paths,
    members,
    files,
    previous: prev,
    previousId: previous.id,
    prevKeys: previous.keys,
    rows: rows || [],
  };
}

/**
 * Cron, after the reconcile of map `built` (src/topicmap.js buildTopicMap, with its `parts`):
 * its splits (planSplits), in one batch: each split a row of `topic_splits`; each part that
 * matched a file that path's centre and counts; each other part a row of `topic_candidates`, a
 * candidate (`new`) when it was a part before too, its path's split is neither open (OPEN_SPLIT)
 * nor dismissed (DISMISSED_SPLIT), and its path is of those first by the threads of it left
 * uncovered (the map's reconcile's count), then by the most threads, whose parts
 * add up to SPLIT_PARTS; a technology's parts `proposed` Features, never written. Every
 * statement holds once per map, so a split run again changes nothing. `{ map, split, candidates,
 * proposed, ms }`, logged, `ms` as the reconcile's (src/topicdrafts.js reconcileMap).
 *
 * `lean(n)`, where given, is splitReasons' `lean` of a topic among `n` confirmed siblings (the
 * balance's pressure, src/topicbalance.js `leanOf`; an area's is 1). `balance`, where given, is
 * called after the batch with what the split read and planned (src/topicbalance.js `balanceMap`),
 * and what it answers is the report's `balance`.
 */
export async function splitMap(env, built, now = new Date(), { lean = null, balance = null } = {}) {
  const parts = built?.parts;
  if (!env.DB || !parts) {
    return { skipped: 'no map' };
  }
  const started = Date.now();
  const at = now.toISOString();
  const keys = [...parts.threads.keys()];
  const lastOf = new Map((built.map?.threads || []).map((t) => [t.key, t.last]));
  const threads = new Map([...parts.threads].map(([k, t]) => [k, { ...t, last: lastOf.get(k) }]));
  const input = await splitInput(env, built, keys);
  // What each part would cover, as the map's reconcile counted it (src/topiccoverage.js).
  const counted = await env.DB.prepare(`SELECT json_extract(report, '$.uncovered') AS u
    FROM topic_reconciles WHERE map = ?`).bind(built.id).first().catch(() => null);
  const uncovered = parse(counted?.u, null);
  const vectorOf = (k) => parts.threads.get(k)?.vector || null;
  // A cluster of the map mostly inside a topic says the topic holds a topic of its own.
  const covered = new Set(parts.clusters.filter((c) => c.area)
    .map((c) => matchCluster(c, input.files, { mean: parts.mean, vectorOf }))
    .filter((m) => m && m.by === 'covered').map((m) => m.path));
  const common = new Set(keys.filter((k) => input.prevKeys.has(k)));
  const plans = planSplits({
    threads,
    mean: parts.mean,
    members: input.members,
    paths: input.paths.map((p) => (lean && p.siblings ? { ...p, lean: lean(p.siblings) } : p)),
    covered,
    files: input.files,
    previous: input.previous,
    common,
    now,
  });
  const db = env.DB;
  const since = new Date(now.getTime() - OPEN_MS).toISOString();
  // The paths whose parts may be candidates: neither open nor dismissed as read now (the batch
  // decides again), those whose parts would cover most of their area first (an area's: a topic's
  // cover none more), then the most threads.
  const fresh = [];
  for (const p of plans.filter((x) => x.kind === 'topic'
    && x.parts.some((part) => !part.match && part.again))) {
    // eslint-disable-next-line no-await-in-loop
    const busy = await db.prepare(`SELECT ${OPEN_SPLIT('?1', '?2', '?3')}
        OR ${DISMISSED_SPLIT('?1')} AS busy`).bind(p.path, built.id, since).first();
    if (!Number(busy?.busy)) {
      fresh.push(p);
    }
  }
  const chosen = new Set();
  let taken = 0;
  const rank = (p) => uncoveredFor(p.path, uncovered) || 0;
  for (const p of fresh.sort((a, b) => rank(b) - rank(a) || b.n - a.n
    || a.path.localeCompare(b.path))) {
    const n = p.parts.filter((part) => !part.match && part.again).length;
    if (!chosen.size || taken + n <= SPLIT_PARTS) {
      chosen.add(p.path);
      taken += n;
    }
  }
  // After the reconcile's numbers (its clusters and dissolved ones, reconcileMap's candidates):
  // a map read back has no dissolved ones, and says where its reconcile's numbers end (`first`).
  let cluster = parts.first ?? parts.clusters.length + parts.dissolved.length;
  const statements = [
    db.prepare('DELETE FROM topic_splits WHERE map < ?').bind(input.previousId ?? built.id),
  ];
  for (const p of plans) {
    const tech = p.kind === 'tech' ? p.path.slice('tech:'.length) : null;
    statements.push(db.prepare(`INSERT OR IGNORE INTO topic_splits (map, kind, path, threads,
        customers, share, cohesion, why, k, agree, apart, tried, found_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
      built.id,
      p.kind,
      tech || p.path,
      p.n,
      p.customers,
      round(p.share),
      round(p.cohesion),
      JSON.stringify(p.why),
      p.k,
      round(p.agree),
      round(p.apart),
      JSON.stringify(p.tried),
      at,
    ));
    for (const part of p.parts) {
      // Every part numbered, matched or not, so that the same plan numbers its parts the same.
      const id = cluster;
      cluster += 1;
      const counts = { centre: part.centre, threads: part.keys.length, customers: part.customers };
      const f = part.match && input.files.find((x) => x.path === part.match.path);
      if (part.match && part.match.by !== 'covered' && f && f.status !== 'writing') {
        // A part that is a file already: its centre and counts, as the reconcile's match.
        statements.push(centreStatement(db, part.match.path, counts, built.id, at));
      } else if (!part.match) {
        const rest = [part.team, JSON.stringify(part.keys), JSON.stringify(part.others),
          part.customers, pack(part.centre), at];
        if (tech) {
          statements.push(db.prepare(`INSERT OR IGNORE INTO topic_candidates (map, cluster, area,
              kind, target, team, threads, others, customers, centre, found_at, state)
            VALUES (?, ?, ?, '${FEATURE}', ?, ?, ?, ?, ?, ?, ?, ?)`)
            .bind(built.id, id, part.area || '', tech, ...rest, part.again ? 'proposed' : 'once'));
        } else {
          // Open and dismissed are decided here, in the batch: two runs at once split a path once.
          statements.push(db.prepare(`INSERT OR IGNORE INTO topic_candidates (map, cluster, area,
              kind, target, team, threads, others, customers, centre, found_at, state, outcome,
              uncovered)
            SELECT ?1, ?2, ?3, '${SPLIT}', ?3, ?4, ?5, ?6, ?7, ?8, ?9, s.state,
              CASE s.state WHEN 'no' THEN 'split dismissed' WHEN 'waiting' THEN 'a split is open'
                WHEN 'later' THEN 'other splits first' ELSE NULL END, ?13
            FROM (SELECT CASE WHEN ?10 = 0 THEN 'once' WHEN ${DISMISSED_SPLIT('?3')} THEN 'no'
              WHEN ${OPEN_SPLIT('?3', '?1', '?11')} THEN 'waiting'
              WHEN ?12 = 0 THEN 'later' ELSE 'new' END AS state) s`)
            .bind(
              built.id,
              id,
              p.path,
              ...rest,
              part.again ? 1 : 0,
              since,
              chosen.has(p.path) ? 1 : 0,
              uncoveredFor(p.path, uncovered),
            ));
        }
      }
    }
  }
  await db.batch(statements);
  const balanced = balance ? await balance(env, built, {
    threads,
    mean: parts.mean,
    members: input.members,
    rows: input.rows,
    planned: plans,
    previousId: input.previousId,
    common,
    now,
  }) : null;
  const report = {
    map: built.id,
    split: plans.filter((p) => p.kind === 'topic' && p.k).map((p) => `${p.path}:${p.k}`),
    candidates: [...chosen],
    proposed: plans.filter((p) => p.kind === 'tech' && p.k).map((p) => `${p.path.slice(5)}:${p.k}`),
    ...(balanced ? { balance: balanced } : {}),
    ms: Date.now() - started,
  };
  console.log(JSON.stringify({ route: 'topics', action: 'split', ...report }));
  return report;
}

/**
 * Map `id` as its split reads it, from what D1 keeps of it and the vectors CONTENT has of its
 * threads now (src/topicmap.js buildTopicMap keeps them nowhere): `{ id, map, parts }`, `parts`
 * as buildTopicMap's (its clusters, the threads' team, customer, likeliest area and vector, the
 * mean of the vectors), but no dissolved clusters, which the split does not read but for their
 * numbers: `first` is where the reconcile's end, after which the split numbers its parts. A
 * thread CONTENT has no vector of any more is in no part. Null for a map that is gone.
 */
export async function storedMap(env, id) {
  const row = await env.DB.prepare(`SELECT m.id, m.map, json_extract(r.report, '$.clusters') AS n,
      (SELECT MAX(c.cluster) FROM topic_candidates c WHERE c.map = m.id
        AND c.kind NOT IN ('${SPLIT}', '${FEATURE}')) AS last
    FROM topic_maps m LEFT JOIN topic_reconciles r ON r.map = m.id WHERE m.id = ?`)
    .bind(id).first();
  if (!row) {
    return null;
  }
  const map = JSON.parse(row.map);
  const threads = map.threads || [];
  const raw = await vectorsOf(env, threads.map((t) => t.key));
  const tags = map.tags || {};
  const out = new Map();
  let mean = null;
  for (const t of threads) {
    const vector = raw.get(t.key) || null;
    if (vector) {
      mean = mean || new Float32Array(vector.length);
      for (let d = 0; d < vector.length; d += 1) {
        mean[d] += vector[d] / raw.size;
      }
    }
    out.set(t.key, {
      team: t.team, org: t.org, area: (t.tags || []).find((g) => tags[g]) || null, vector,
    });
  }
  const clusters = (map.topics || []).map((topic) => {
    const keys = threads.filter((t) => t.topic === topic.id).map((t) => t.key);
    const vs = keys.map((k) => out.get(k).vector).filter(Boolean);
    return {
      id: topic.id,
      area: topic.area ?? null,
      keys,
      centre: vs.length ? meanOf(vs) : null,
      why: topic.concentrated || null,
    };
  }).filter((c) => c.centre);
  return {
    id: row.id,
    map,
    parts: {
      mean,
      clusters,
      dissolved: [],
      threads: out,
      // Where the reconcile's numbers end: its clusters and dissolved ones (its report), and no
      // fewer than its candidates and the map's topics.
      first: Math.max(
        Number(row.n) || 0,
        row.last == null ? 0 : Number(row.last) + 1,
        (map.topics || []).length,
      ),
    },
  };
}

/**
 * What a map's split came to, counted, added to its reconcile's report (`topic_reconciles`),
 * which the Topics page shows: the reconcile is done once its report has `split`. A split that
 * failed is recorded as `{ error }`.
 */
export async function recordSplit(env, map, split) {
  const counted = split.error ? { error: split.error } : {
    split: split.split?.length || 0,
    candidates: split.candidates?.length || 0,
    proposed: split.proposed?.length || 0,
    ...(split.balance ? {
      balance: split.balance.error ? { error: split.balance.error } : {
        proposals: split.balance.proposals, again: split.balance.again?.length || 0,
      },
    } : {}),
    ms: split.ms,
  };
  await env.DB.prepare(`UPDATE topic_reconciles SET report = json_set(COALESCE(report, '{}'),
      '$.split', json(?2)) WHERE map = ?1`).bind(map, JSON.stringify(counted)).run();
  return counted;
}

/**
 * Map `id`, reconciled, split in an invocation of its own (src/topicrebuild.js runRebuild): read
 * back (storedMap), split (splitMap, which changes nothing run again) and recorded (recordSplit).
 * Logged with how long the read took. `{ map, split?, error? }`. `opts` are splitMap's.
 */
export async function splitStored(env, id, now = new Date(), opts = {}) {
  const started = Date.now();
  const built = await storedMap(env, id).catch((e) => ({ error: e.message }));
  if (!built || built.error) {
    const error = built?.error || 'the map is gone';
    await recordSplit(env, id, { error }).catch(() => null);
    return { map: id, error };
  }
  const readMs = Date.now() - started;
  const split = await splitMap(env, built, now, opts).catch((e) => ({ error: e.message }));
  const counted = await recordSplit(env, id, split);
  console.log(JSON.stringify({
    route: 'topics', action: 'split', map: id, read_ms: readMs, ...counted,
  }));
  return { map: id, split: counted, ...(split.error ? { error: split.error } : {}) };
}

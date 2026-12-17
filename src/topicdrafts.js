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
 * Drafts from the cron (docs/ARCHITECTURE.md, "Labels and facts"; docs/STATE-MACHINES.md, "Topic
 * drafts"; docs/models/TopicDrafts.tla). The weekly topic map (src/topicmap.js) stays as it is;
 * after the cron or a Rebuild builds one that takes its turn (src/topicmap.js claimReconcile, at
 * most one a MIN_RECONCILE_GAP), it is reconciled with the topic files (`reconcileMap`):
 *
 * 1. Each cluster of an area is matched against every file under that area, confirmed, draft and
 *    dismissed (`matchCluster`): by the threads Clef put in the file's topic against the cluster's
 *    (Jaccard, MATCH), or, for a file Clef has asked on too few of them yet, by its centre
 *    (`topic_centres`, CENTRE_MATCH). A match updates the path's centre and counts in D1, never
 *    its file. A cluster mostly inside a topic (COVERED) is that topic's, and updates nothing.
 * 2. A cluster that matches nothing and was a cluster of the map before too (MATCH) is a
 *    candidate (`topic_candidates`). One that `areaTopics` dissolved as one team's concern is a
 *    candidate for that team's knowledge base; one product's is proposed as a Feature and not
 *    written (the catalog has no drafts); one customer's is dissolved, as ever.
 *
 * Then every cron run (`proposeTopics`), a few at a time: the namer names the candidates, with a
 * description Clef can answer; Clef is asked it on the candidate's most typical threads and as
 * many of its area's others (CHECK); and the drafts that pass are written, one at a time and
 * DRAFTS_PER_MAP a map at most, to `areas/<area>/<slug>.md` of the knowledge base of the team Clef
 * says it is the work of (src/topicteams.js; the team most of its threads are filed under is the
 * prior, and no answer leaves it unwritten), `status: draft`, as the inbox (BY), with no thread,
 * customer or message in it. Their answers come from stage 2's backfill (src/topicbackfill.js),
 * under its daily cap. A draft the cron wrote that no cluster matched for STALE_MAPS maps, and that
 * nobody follows, is removed (`removeStaleDrafts`): first made unfollowable in D1
 * (`topic_centres.removing`, which no compile writes), then its file deleted from the blob it was
 * read as. Every file written or removed is a row of `topic_writes`, what stage 5's review starts
 * from (`cronWrites`).
 */

import { packVectors, unpackVectors } from './trends.js';
import { askNamer } from './topicmap.js';
import {
  areaFile, AREAS, CONFIRMED, isTopicId, parseArea, parentOf, TOPIC_ROWS, TOPIC_TYPE,
} from './areas.js';
import { DRAFT, FOLLOWED_TOPIC, KB_IO } from './topicconfirm.js';
import { BY, namesOne } from './topicnames.js';
import { teamFor } from './topicteams.js';
import {
  areaCoverage, RANK, uncoveredFor, uncoveredOf,
} from './topiccoverage.js';
import {
  askTopics, garbled, stateOf, threadMessages, threadReactions, TOPIC_MIN,
} from './label.js';

// Who the cron writes as, and the namer's check, shared with the review (src/topicnames.js).
export { BY, namesOne };

/** A cluster is a file's topic, or the cluster of the map before, at this Jaccard or above. */
export const MATCH = 0.5;
/**
 * A cluster is a file's by their centres at this cosine or above, in the map's centred space: of
 * December's map, no two clusters' centres were nearer than 0.74.
 */
export const CENTRE_MATCH = 0.8;
/** A file's threads are those Clef put in it once it answered this share of its parent's. */
export const ANSWERED = 0.8;
/** A cluster with this share of its threads in a file's topic is that topic's, in part. */
export const COVERED = 0.6;
/** A draft the cron wrote and no cluster matched for this many maps in a row is removed. */
export const STALE_MAPS = 3;
/** At most this many drafts are written of a map; the rest wait for the next. */
export const DRAFTS_PER_MAP = 10;
/**
 * Clef's check: a draft says yes to at least CHECK of its own threads asked, and to at most
 * 1 - CHECK of its area's others.
 */
export const CHECK = 0.7;
/** Threads of its own, and of the area's others, the check asks. */
export const CHECK_THREADS = 8;
/** Answers of each side a check needs: fewer, and it is asked again. */
export const CHECK_MIN = 5;
/** Candidates checked a cron run. */
export const CHECKS_PER_RUN = 2;
/** Failed checks of a candidate before it is `no` for its map (the next map's is asked again). */
export const CHECK_TRIES = 3;
/** Failed writes of a draft before it is `no` for its map, as CHECK_TRIES is of the checks. */
export const WRITE_TRIES = 3;
/** Candidates named a cron run, in one call of the namer. */
export const NAMES_PER_RUN = 30;
/** How often a candidate is named before it is let go. */
export const NAME_TRIES = 3;
/** Stale drafts removed a cron run. */
export const REMOVALS_PER_RUN = 3;
/** How long a removed draft's path stays unfollowable, and unwritten, after its deletion. */
export const REMOVED_MS = 86400000;
/** How long a claim of a check, a write or a removal holds. */
export const CLAIM_MS = 10 * 60000;
/** A candidate is of two customers or more: one customer's cluster is theirs to say. */
export const MIN_CUSTOMERS = 2;
/** Titles the namer reads of a candidate, the most typical first. */
const TITLES = 12;
const MAX_NAME = 80;
const MAX_WHAT = 300;
const DAY_MS = 86400000;

// ---- the match ----------------------------------------------------------------------------

/** `|a ∩ b| / |a ∪ b|` of key lists or Sets, of those in `universe` only, where given. */
export function jaccard(a, b, universe = null) {
  const keep = (x) => new Set([...x].filter((k) => !universe || universe.has(k)));
  const A = keep(a);
  const B = keep(b);
  let both = 0;
  for (const k of A) {
    if (B.has(k)) {
      both += 1;
    }
  }
  const all = A.size + B.size - both;
  return all ? both / all : 0;
}

/** The cosine of centres `a` and `b` (as stored, not centred) with `mean` taken away from both. */
export function centreSim(a, b, mean) {
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] - (mean ? mean[i] : 0);
    const y = b[i] - (mean ? mean[i] : 0);
    ab += x * y;
    aa += x * x;
    bb += y * y;
  }
  return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
}

/** The mean of `vectors`, or null for none. */
function meanOf(vectors) {
  if (!vectors.length) {
    return null;
  }
  const m = new Float32Array(vectors[0].length);
  for (const v of vectors) {
    for (let d = 0; d < m.length; d += 1) {
      m[d] += v[d] / vectors.length;
    }
  }
  return m;
}

/**
 * The file cluster `cluster` (`{ area, keys, centre }`) is the topic of, of `files` (`[{ path,
 * status, yes, asked, due, centre }]`: `yes` the map's threads Clef put in it, `asked` how many
 * of them it asked, `due` how many are in its parent, `centre` its centre or null), or null. A file
 * under the cluster's area is matched by its threads where Clef asked ANSWERED of its parent's
 * (Jaccard at MATCH or above: `by: 'answers'`; COVERED of the cluster's threads in it: `by:
 * 'covered'`), else by its centre (`topic_centres`, else the mean of the vectors of the threads
 * it has, `vectorOf`), at CENTRE_MATCH or above in the map's space (`mean`): `by: 'centre'`.
 * `{ path, by, score }`, the best: by threads before by centre. A split's parts are matched so
 * too, and `covered` is a reason to split the topic (src/topicsplit.js).
 */
export function matchCluster(cluster, files, { mean = null, vectorOf = () => null } = {}) {
  const keys = new Set(cluster.keys);
  let best = null;
  const better = (m) => {
    const rank = (x) => (x.by === 'centre' ? 0 : 1);
    if (!best || rank(m) > rank(best) || (rank(m) === rank(best) && m.score > best.score)) {
      best = m;
    }
  };
  for (const f of files) {
    if (cluster.area && String(f.path).startsWith(`${cluster.area}/`)) {
      const yes = f.yes || new Set();
      if (f.due > 0 && f.asked >= ANSWERED * f.due) {
        const score = jaccard(keys, yes);
        let inIt = 0;
        for (const k of keys) {
          inIt += yes.has(k) ? 1 : 0;
        }
        if (score >= MATCH) {
          better({ path: f.path, by: 'answers', score });
        } else if (keys.size && inIt / keys.size >= COVERED) {
          better({ path: f.path, by: 'covered', score: inIt / keys.size });
        }
      } else {
        const centre = f.centre || meanOf([...yes].map(vectorOf).filter(Boolean));
        const score = centre ? centreSim(cluster.centre, centre, mean) : 0;
        if (score >= CENTRE_MATCH) {
          better({ path: f.path, by: 'centre', score });
        }
      }
    }
  }
  return best;
}

/** What `areaTopics` said a dissolved cluster is concentrated on, as a candidate's kind. */
export function routeOf(why) {
  const m = /^(customer|team|product):(.+)$/.exec(String(why || ''));
  if (!m) {
    return { kind: 'topic' };
  }
  return m[1] === 'customer' ? { kind: 'customer', target: m[2] } : { kind: m[1], target: m[2] };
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

/**
 * The reconcile of a map, without D1: `clusters` (`[{ id, area, keys, centre, why }]`, the map's
 * and the dissolved ones), `threads` (key → `{ team, org, area, vector }`), `previous` (the
 * clusters of the map before, key lists, and `common`: the keys both maps have), `files` (as
 * matchCluster reads them; `status` each). `{ matched: Map(path → { id, by, score }), candidates:
 * [{ id, area, kind, target, team, keys, others, customers, centre, state, outcome? }], missed:
 * [path], whole: [id], matches: [{ id, path, by, score }] }`: `matched` a path's best cluster,
 * `missed` the drafts no cluster matched, `whole` the clusters that are their area (fewer than
 * CHECK_MIN of its other threads left), which are the area's and no candidate, `matches` each
 * cluster's file (inside one too, `covered`), which an address of the cluster is read as
 * (src/topicpage.js).
 */
export function reconcile({
  clusters, threads, previous = [], common = null, files, mean = null,
}) {
  const vectorOf = (k) => threads.get(k)?.vector || null;
  const matched = new Map();
  const covered = new Set();
  const candidates = [];
  const matches = [];
  const whole = [];
  for (const c of clusters.filter((x) => x.area)) {
    const route = routeOf(c.why);
    const m = route.kind === 'customer' ? null : matchCluster(c, files, { mean, vectorOf });
    if (m) {
      matches.push({
        id: c.id, path: m.path, by: m.by, score: m.score,
      });
    }
    if (m && m.by === 'covered') {
      covered.add(m.path);
    } else if (m) {
      if (!matched.has(m.path) || matched.get(m.path).score < m.score) {
        matched.set(m.path, { id: c.id, by: m.by, score: m.score });
      }
    } else if (route.kind !== 'customer') {
      // The area's others for Clef's check: spread over how near they are to its centre.
      const inIt = new Set(c.keys);
      const near = [...threads].filter(([k, t]) => t.area === c.area && !inIt.has(k) && t.vector)
        .map(([k, t]) => [k, centreSim(t.vector, c.centre, mean)])
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      if (near.length < CHECK_MIN) {
        // The whole of its area, or nearly (an area too small to split, areaTopics' k = 1): it
        // is the area itself, which no check could tell it apart from.
        whole.push(c.id);
        // eslint-disable-next-line no-continue
        continue;
      }
      const again = previous.some((p) => jaccard(c.keys, p, common) >= MATCH);
      const customers = new Set(c.keys.map((k) => threads.get(k)?.org).filter(Boolean)).size;
      let state = 'new';
      let outcome = null;
      if (!again) {
        state = 'once';
      } else if (customers < MIN_CUSTOMERS) {
        state = 'no';
        outcome = 'one customer';
      } else if (route.kind === 'product') {
        state = 'proposed';
      }
      const step = near.length / CHECK_THREADS;
      const others = near.length <= CHECK_THREADS ? near.map(([k]) => k)
        : Array.from({ length: CHECK_THREADS }, (_, j) => near[Math.floor(j * step)][0]);
      candidates.push({
        id: c.id,
        area: c.area,
        kind: route.kind,
        target: route.target || null,
        team: route.kind === 'team' ? route.target : most(c.keys.map((k) => threads.get(k)?.team)),
        keys: c.keys,
        others,
        customers,
        centre: c.centre,
        state,
        outcome,
      });
    }
  }
  const missed = files.filter((f) => f.status === DRAFT && !matched.has(f.path)
    && !covered.has(f.path)).map((f) => f.path);
  return {
    matched, candidates, missed, whole, matches,
  };
}

// ---- the reconcile, in D1 -----------------------------------------------------------------

const pack = (v) => (v ? packVectors([v]) : null);
const unpack = (s) => (s ? unpackVectors(s)[0] : null);
const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * The files the clusters of a map are matched against, with what Clef answered on the map's
 * threads `keys`: every path below the areas any team has (`TOPIC_ROWS`: its status), and the
 * paths whose draft is being written (a centre and no file yet), `[{ path, status, yes, asked,
 * due, centre }]`.
 */
export async function filesOf(env, keys) {
  const list = JSON.stringify(keys);
  const [{ results: rows }, { results: centres }, { results: yes }, { results: due },
    { results: asked }] = await Promise.all([
    env.DB.prepare(`SELECT id, status FROM (${TOPIC_ROWS}) WHERE depth > 1`).all(),
    env.DB.prepare('SELECT path, centre FROM topic_centres WHERE removed_at IS NULL').all(),
    env.DB.prepare(`SELECT a.area, a.thread FROM thread_areas a JOIN json_each(?1) k
      ON k.value = a.thread WHERE instr(a.area, '/') > 0`).bind(list).all(),
    env.DB.prepare(`SELECT a.area, COUNT(*) AS n FROM thread_areas a JOIN json_each(?1) k
      ON k.value = a.thread GROUP BY a.area`).bind(list).all(),
    env.DB.prepare(`SELECT j.key AS path, COUNT(*) AS n FROM labels l JOIN json_each(?1) k
      ON k.value = l.thread, json_each(l.subtopics) j WHERE l.subtopics IS NOT NULL
      GROUP BY j.key`).bind(list).all(),
  ]);
  const yesOf = new Map();
  for (const r of yes || []) {
    yesOf.set(r.area, (yesOf.get(r.area) || new Set()).add(r.thread));
  }
  const dueOf = new Map((due || []).map((r) => [r.area, Number(r.n)]));
  const askedOf = new Map((asked || []).map((r) => [r.path, Number(r.n)]));
  const centreOf = new Map((centres || []).map((r) => [r.path, unpack(r.centre)]));
  const paths = new Map((rows || []).map((r) => [r.id, r.status || CONFIRMED]));
  // A draft being written: no file yet, its centre already (writeDraft).
  for (const p of centreOf.keys()) {
    if (!paths.has(p)) {
      paths.set(p, 'writing');
    }
  }
  return [...paths].map(([path, status]) => ({
    path,
    status,
    yes: yesOf.get(path) || new Set(),
    asked: askedOf.get(path) || 0,
    due: dueOf.get(parentOf(path)) || 0,
    centre: centreOf.get(path) || null,
  }));
}

/**
 * The clusters of the reconciled map before map `id` (`reconciled_at`: a map that only showed is
 * none), as key lists, theirs and its dissolved ones (not the parts of its splits,
 * src/topicsplit.js), and its threads' keys.
 */
export async function previousOf(env, id) {
  const prev = await env.DB.prepare(`SELECT id FROM topic_maps WHERE reconciled_at IS NOT NULL
    AND id < ? ORDER BY built_at DESC, id DESC LIMIT 1`).bind(id).first();
  if (!prev) {
    return { id: null, clusters: [], keys: new Set() };
  }
  const [{ results }, { results: rows }] = await Promise.all([
    env.DB.prepare(`SELECT json_extract(t.value, '$.key') AS k, json_extract(t.value, '$.topic') AS c
      FROM topic_maps m, json_each(m.map, '$.threads') t WHERE m.id = ?`).bind(prev.id).all(),
    env.DB.prepare(`SELECT threads FROM topic_candidates WHERE map = ?
      AND kind NOT IN ('split', 'feature')`).bind(prev.id).all(),
  ]);
  const by = new Map();
  for (const r of results || []) {
    by.set(r.c, [...(by.get(r.c) || []), r.k]);
  }
  return {
    id: prev.id,
    clusters: [...by.values(), ...(rows || []).map((r) => parse(r.threads, []))],
    keys: new Set((results || []).map((r) => r.k)),
  };
}

/** The statement that makes `path`'s centre and counts cluster `c`'s, of map `map`. */
export const centreStatement = (db, path, c, map, at) => db.prepare(`INSERT INTO topic_centres (path,
    centre, threads, customers, map, matched_at, missed, missed_map)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?5)
  ON CONFLICT (path) DO UPDATE SET centre = excluded.centre, threads = excluded.threads,
    customers = excluded.customers, map = excluded.map, matched_at = excluded.matched_at,
    missed = 0, missed_map = excluded.missed_map`)
  .bind(path, pack(c.centre), c.threads, c.customers, map, at);

/**
 * Reconciles map `built` (src/topicmap.js buildTopicMap, with its `parts`) with the topic files:
 * the paths matched get their centre and counts, the drafts no cluster matched a map more of
 * `missed`, and the clusters that matched nothing are rows of `topic_candidates`, the
 * candidates among them those that were a cluster of the map before too. Every statement holds
 * once per map, so a reconcile run again changes nothing. `{ map, matched, candidates, missed,
 * ms }`, logged: `ms` from its first read to its batch (the Workers' clock moves at I/O only, so it
 * holds the CPU in between).
 */
export async function reconcileMap(env, built, now = new Date()) {
  const parts = built?.parts;
  if (!env.DB || !parts) {
    return { skipped: 'no map' };
  }
  const started = Date.now();
  const at = now.toISOString();
  const keys = [...parts.threads.keys()];
  const [files, previous, coverage] = await Promise.all([
    filesOf(env, keys),
    previousOf(env, built.id),
    // What its candidates would cover (src/topiccoverage.js): a failed count ranks none.
    areaCoverage(env, now).catch(() => null),
  ]);
  const uncovered = coverage && uncoveredOf(coverage);
  const common = new Set(keys.filter((k) => previous.keys.has(k)));
  const clusters = [...parts.clusters, ...parts.dissolved];
  const {
    matched, candidates, missed, whole, matches,
  } = reconcile({
    clusters, threads: parts.threads, previous: previous.clusters, common, files, mean: parts.mean,
  });
  const byId = new Map(clusters.map((c) => [c.id, c]));
  const counts = (c) => ({
    centre: c.centre,
    threads: c.keys.length,
    customers: new Set(c.keys.map((k) => parts.threads.get(k)?.org).filter(Boolean)).size,
  });
  const db = env.DB;
  const statements = [
    ...[...matched]
      .map(([path, m]) => centreStatement(db, path, counts(byId.get(m.id)), built.id, at)),
    // A map is counted once of each: run again, or an older map's after a newer one, it is not.
    db.prepare(`UPDATE topic_centres SET missed = missed + 1, missed_map = ?1
      WHERE path IN (SELECT value FROM json_each(?2)) AND COALESCE(missed_map, 0) < ?1`)
      .bind(built.id, JSON.stringify(missed)),
    ...candidates.map((c) => db.prepare(`INSERT OR IGNORE INTO topic_candidates (map, cluster,
        area, kind, target, team, threads, others, customers, centre, state, outcome, found_at,
        uncovered)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        built.id,
        c.id,
        c.area,
        c.kind,
        c.target,
        c.team,
        JSON.stringify(c.keys),
        JSON.stringify(c.others),
        c.customers,
        pack(c.centre),
        c.state,
        c.outcome,
        at,
        uncoveredFor(c.area, uncovered),
      )),
    // Each cluster's file, for the addresses of the clusters (src/topicpage.js), as long as its
    // map is kept: a record, which nothing here reads.
    ...matches.map((m) => db.prepare(`INSERT OR REPLACE INTO topic_matches (map, cluster, path,
        by, score) VALUES (?, ?, ?, ?, ?)`).bind(built.id, m.id, m.path, m.by, m.score)),
    db.prepare('DELETE FROM topic_matches WHERE map NOT IN (SELECT id FROM topic_maps)'),
    // The candidates of the maps before the previous one: the previous one's are what the next
    // map's are told from.
    db.prepare('DELETE FROM topic_candidates WHERE map < ?').bind(previous.id ?? built.id),
    // A centre no file has, a week after it was last matched: a draft whose write never came.
    db.prepare(`DELETE FROM topic_centres WHERE removing IS NULL AND removed_at IS NULL
      AND path NOT IN (SELECT id FROM areas) AND COALESCE(matched_at, '') < ?`)
      .bind(new Date(now.getTime() - 7 * DAY_MS).toISOString()),
    db.prepare(`INSERT OR REPLACE INTO topic_reconciles (map, mean, at, report)
      VALUES (?, ?, ?, ?)`).bind(built.id, pack(parts.mean), at, JSON.stringify({
      clusters: clusters.length,
      matched: matched.size,
      areas: whole.length,
      candidates: candidates.filter((c) => c.state === 'new').length,
      proposed: candidates.filter((c) => c.state === 'proposed').length,
      once: candidates.filter((c) => c.state === 'once').length,
      missed: missed.length,
      // Each area's coverage as it ranked the candidates, which the split ranks its parts by.
      ...(coverage ? { coverage, uncovered } : {}),
    })),
  ];
  await db.batch(statements);
  const report = {
    map: built.id,
    matched: matched.size,
    areas: whole.length,
    candidates: candidates.filter((c) => c.state === 'new').length,
    proposed: candidates.filter((c) => c.state === 'proposed').map((c) => c.target),
    missed: missed.length,
    ms: Date.now() - started,
  };
  console.log(JSON.stringify({ route: 'topics', action: 'reconcile', ...report }));
  return report;
}

/** The topic map whose turn it is (src/topicmap.js afterBuilt), reconciled. */
export const reconcileAfter = (env, built) => reconcileMap(env, built)
  .catch((e) => ({ error: e.message }));

// ---- naming -------------------------------------------------------------------------------

export const DRAFT_NAMER = 'You name new topics of a support inbox: groups of threads between'
  + ' Adobe and its enterprise customers about Adobe Experience Manager and the products around'
  + ' it, which no topic of their area asks about yet. For each you get its area, the topics the'
  + ' area has, and the titles of its most typical threads. Give each a name of two to five'
  + ' words, in sentence case, as specific as the threads allow and unlike the area\'s topics,'
  + ' and a question: what completes "Is this thread about …?" so that a classifier can tell'
  + ' these threads from the rest of the area, as a noun phrase (for example "purging a CDN cache,'
  + ' and pages that stay stale after a publish"). Name no customer, company, brand, site or'
  + ' person, and not Adobe or AEM alone. Answer with JSON only: [{"id": 0, "name": "…",'
  + ' "question": "…"}, …], every candidate once.';

const tidy = (s) => String(s || '').replace(/\s+/g, ' ').trim().replace(/^["'`*\s]+|["'`*\s]+$/g, '');

/** A topic's path segment of `name`: lower case words and -, at most 40, or null. */
export function slugOf(name) {
  const s = String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const cut = s.length > 40 ? s.slice(0, 40).replace(/-[^-]*$/, '') : s;
  return /^[a-z][a-z0-9-]{0,39}$/.test(cut) ? cut : null;
}

/**
 * What the namer answered for candidates `rows`, by cluster: `{ name, what }`, or null for one it
 * named badly (too long, garbled, a customer's name in it: `customers`, by cluster).
 */
export function parseDraftNames(text, rows, customers = new Map()) {
  const json = String(text || '').match(/\[[\s\S]*\]/);
  const list = parse(json && json[0], []);
  const out = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    const row = rows[Number(item?.id)];
    const name = tidy(item?.name).replace(/[.:]$/, '');
    const what = tidy(item?.question).replace(/^is this thread about\s+/i, '').replace(/[?.]$/, '');
    if (row && !out.has(row.cluster) && name && name.length <= MAX_NAME && what.length >= 10
      && what.length <= MAX_WHAT && !garbled(name) && !garbled(what)) {
      const named = namesOne(`${name} ${what}`, customers.get(row.cluster) || []);
      out.set(row.cluster, named ? { named: true }
        : { name: name.charAt(0).toUpperCase() + name.slice(1), what });
    }
  }
  return out;
}

/**
 * Cron: the candidates of map `map` that are not named yet, NAMES_PER_RUN at most, those that
 * would cover most of their area first (src/topiccoverage.js RANK), in one call
 * of the namer (src/topicmap.js askNamer). Each name is stored once (from `new` to `named`, with
 * its path): two runs at once keep the first's. A path some team's tree has is a match, never a
 * second file. A call that failed names nothing: they are named by the next run, NAME_TRIES times.
 */
export async function nameCandidates(env, map, now = new Date()) {
  const { results: rows } = await env.DB.prepare(`SELECT * FROM topic_candidates
    WHERE map = ? AND state = 'new' ORDER BY ${RANK} LIMIT ?`).bind(map, NAMES_PER_RUN).all();
  if (!(rows || []).length) {
    return { named: 0 };
  }
  const keysOf = (r) => parse(r.threads, []);
  const all = rows.flatMap((r) => keysOf(r).slice(0, TITLES));
  const [{ results: titles }, { results: topics }, { results: orgs }] = await Promise.all([
    env.DB.prepare(`SELECT t.thread, COALESCE(l.title, t.title) AS title FROM threads t
      LEFT JOIN labels l ON l.thread = t.thread WHERE t.thread IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(all)).all(),
    env.DB.prepare(`SELECT id, name, what, parent FROM (${TOPIC_ROWS})`).all(),
    env.DB.prepare(`SELECT DISTINCT t.thread, o.slug, o.name FROM threads t JOIN orgs o
      ON o.slug = t.org WHERE t.thread IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(rows.flatMap(keysOf))).all(),
  ]);
  const titleOf = new Map((titles || []).map((t) => [t.thread, t.title]));
  const orgOf = new Map();
  for (const o of orgs || []) {
    orgOf.set(o.thread, [o.slug, o.name]);
  }
  const customers = new Map(rows.map((r) => [r.cluster,
    [...new Set(keysOf(r).flatMap((k) => orgOf.get(k) || []))]]));
  const areaOf = new Map((topics || []).map((t) => [t.id, t]));
  const user = rows.map((r, i) => [
    `Candidate ${i}, in the area ${areaOf.get(r.area)?.name || r.area}`
      + ` (${areaOf.get(r.area)?.what || ''}).`,
    `Topics the area has: ${(topics || []).filter((t) => t.parent === r.area).map((t) => t.name).join('; ') || 'none'}.`,
    'Titles of its most typical threads:',
    ...keysOf(r).slice(0, TITLES).map((k) => titleOf.get(k)).filter(Boolean)
      .map((t) => `- ${t}`),
  ].join('\n')).join('\n\n');
  const answer = await askNamer(env, DRAFT_NAMER, user, { maxTokens: 4000 });
  const names = answer ? parseDraftNames(answer.text, rows, customers) : new Map();
  const taken = new Set((topics || []).map((t) => t.id));
  const { results: mine } = await env.DB.prepare(`SELECT path FROM topic_candidates
    WHERE map = ? AND path IS NOT NULL`).bind(map).all();
  for (const r of mine || []) {
    taken.add(r.path);
  }
  let named = 0;
  for (const r of rows) {
    const got = names.get(r.cluster);
    const slug = got?.name ? slugOf(got.name) : null;
    const path = slug ? `${r.area}/${slug}` : null;
    let sql;
    let binds;
    if (got?.named) {
      sql = "UPDATE topic_candidates SET state = 'no', outcome = 'named a customer' WHERE map = ? AND cluster = ? AND state = 'new'";
      binds = [map, r.cluster];
    } else if (!path || !isTopicId(path)) {
      // Not named (the call failed, or this one badly): again next run, a few times.
      sql = `UPDATE topic_candidates SET tries = tries + 1,
          state = CASE WHEN tries + 1 >= ? THEN 'no' ELSE state END,
          outcome = CASE WHEN tries + 1 >= ? THEN 'unnamed' ELSE outcome END
        WHERE map = ? AND cluster = ? AND state = 'new'`;
      binds = [NAME_TRIES, NAME_TRIES, map, r.cluster];
    } else if (taken.has(path)) {
      // A path a team's tree has, or another candidate of the map: that topic, no second file.
      sql = "UPDATE topic_candidates SET state = 'matched', path = ?, outcome = 'path' WHERE map = ? AND cluster = ? AND state = 'new'";
      binds = [path, map, r.cluster];
    } else {
      taken.add(path);
      sql = "UPDATE topic_candidates SET state = 'named', name = ?, what = ?, path = ?, tries = 0 WHERE map = ? AND cluster = ? AND state = 'new'";
      binds = [got.name, got.what, path, map, r.cluster];
      named += 1;
    }
    // eslint-disable-next-line no-await-in-loop
    await env.DB.prepare(sql).bind(...binds).run();
  }
  console.log(JSON.stringify({
    route: 'topics', action: 'name', map, asked: rows.length, named, at: now.toISOString(),
  }));
  return { named, asked: rows.length };
}

// ---- Clef's check -------------------------------------------------------------------------

/** Thread `key` as Clef reads it, or null (gone, no messages). */
async function stateFor(env, key) {
  const thread = await env.DB.prepare('SELECT * FROM threads WHERE thread = ?').bind(key).first();
  if (!thread) {
    return null;
  }
  const [messages, rx, org] = await Promise.all([
    threadMessages(env, thread),
    threadReactions(env, key),
    env.DB.prepare('SELECT type FROM orgs WHERE slug = ?').bind(thread.org).first(),
  ]);
  return messages.length
    ? stateOf({ ...thread, org_type: (org && org.type) || 'customer' }, messages, rx.by) : null;
}

/**
 * Clef asked topic `topic` (`{ id, what }`) on threads `keys`, a thread a call: `{ yes, n,
 * failed }`, `n` the threads it answered, `failed` those whose call failed (no answer).
 */
async function askOn(env, topic, keys) {
  const out = { yes: 0, n: 0, failed: 0 };
  for (let i = 0; i < keys.length; i += 4) {
    // eslint-disable-next-line no-await-in-loop -- four threads at a time
    await Promise.all(keys.slice(i, i + 4).map(async (k) => {
      const state = await stateFor(env, k).catch(() => null);
      if (!state) {
        return;
      }
      const got = await askTopics(env, state, [topic]);
      const p = got.answers[topic.id];
      if (typeof p !== 'number') {
        out.failed += 1;
      } else {
        out.n += 1;
        out.yes += p >= TOPIC_MIN ? 1 : 0;
      }
    }));
  }
  return out;
}

/**
 * Clef's check of candidate `row`: its question on its CHECK_THREADS most typical threads and on
 * its area's `others`. `{ pass, own, others }`, or `{ failed }` when Clef answered fewer than
 * CHECK_MIN of either: a failure is no answer, and it is asked again.
 */
export async function checkCandidate(env, row) {
  const topic = { id: row.path, what: row.what };
  const [own, others] = await Promise.all([
    askOn(env, topic, parse(row.threads, []).slice(0, CHECK_THREADS)),
    askOn(env, topic, parse(row.others, []).slice(0, CHECK_THREADS)),
  ]);
  if (own.n < CHECK_MIN || others.n < CHECK_MIN) {
    return { failed: true, own, others };
  }
  const pass = own.yes / own.n >= CHECK && others.yes / others.n <= 1 - CHECK;
  return { pass, own: `${own.yes}/${own.n}`, others: `${others.yes}/${others.n}` };
}

/**
 * Cron: CHECKS_PER_RUN named candidates of map `map` checked (checkCandidate), each claimed for
 * CLAIM_MS: `checked` when Clef tells it apart, `no` when it does not (for this map: the next
 * map's cluster is asked again). A failed check keeps its claim's time, so the runs take turns:
 * those never tried first, then the one tried longest ago, each by how much of its area it would
 * cover (RANK); after CHECK_TRIES failures it is `no`
 * too, for this map only, so that one that always fails takes no other's turn
 * (docs/models/TopicChecks.tla).
 */
export async function checkCandidates(env, map, now = new Date()) {
  const at = now.toISOString();
  const stale = new Date(now.getTime() - CLAIM_MS).toISOString();
  const { results } = await env.DB.prepare(`SELECT * FROM topic_candidates WHERE map = ?
      AND state = 'named' AND (claimed_at IS NULL OR claimed_at < ?)
    ORDER BY claimed_at IS NOT NULL, claimed_at, ${RANK} LIMIT ?`)
    .bind(map, stale, CHECKS_PER_RUN).all();
  const out = { checked: 0, no: 0, failed: 0 };
  for (const row of results || []) {
    // eslint-disable-next-line no-await-in-loop
    const claim = await env.DB.prepare(`UPDATE topic_candidates SET claimed_at = ?
      WHERE map = ? AND cluster = ? AND state = 'named' AND (claimed_at IS NULL OR claimed_at < ?)`)
      .bind(at, map, row.cluster, stale).run();
    if (claim?.meta?.changes) {
      // eslint-disable-next-line no-await-in-loop
      const res = await checkCandidate(env, row).catch((e) => ({ failed: true, error: e.message }));
      const tries = Number(row.tries || 0) + (res.failed ? 1 : 0);
      const left = res.failed && tries < CHECK_TRIES;
      const state = left ? 'named' : (res.pass && 'checked') || 'no';
      const outcome = res.failed ? `check failed (${tries} of ${CHECK_TRIES})`
        : `own ${res.own}, others ${res.others}`;
      // eslint-disable-next-line no-await-in-loop
      await env.DB.batch([
        env.DB.prepare(`UPDATE topic_candidates SET state = ?, outcome = ?, tries = ?,
            claimed_at = ? WHERE map = ? AND cluster = ? AND state = 'named' AND claimed_at = ?`)
          // Its writes' tries start at none (writeDraft).
          .bind(state, outcome, state === 'checked' ? 0 : tries, left ? at : null, map, row.cluster, at),
        // What the Topics page shows beside the draft, for as long as it is one (a failed check
        // is no answer, and is kept as none).
        ...(res.failed ? [] : [env.DB.prepare(`INSERT OR REPLACE INTO topic_checks (path, map,
            cluster, own, others, pass, at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .bind(row.path, map, row.cluster, res.own, res.others, res.pass ? 1 : 0, at)]),
      ]);
      out[res.failed ? 'failed' : (res.pass && 'checked') || 'no'] += 1;
      console.log(JSON.stringify({
        route: 'topics', action: 'check', map, cluster: row.cluster, path: row.path, outcome,
      }));
    }
  }
  return out;
}

// ---- the writer ---------------------------------------------------------------------------

/** A draft topic's file, as the cron writes it: what it asks, nothing of its threads. */
export const draftFile = (name, what) => areaFile({
  title: name, what, status: DRAFT, type: TOPIC_TYPE,
}, 'Found by the inbox: threads of this area that no topic asked about yet. Follow it to confirm'
  + ' it, or dismiss it on the Topics page.');

/** A part of a topic's split (src/topicsplit.js), as the cron writes it. */
export const partFile = (name, what) => areaFile({
  title: name, what, status: DRAFT, type: TOPIC_TYPE,
}, 'Found by the inbox: a part of the topic above it, apart from the rest of its threads. Follow'
  + ' it to confirm it, or dismiss it on the Topics page.');

/**
 * Writes candidate `row`'s draft (claimed, `writing`), from the newest map's space (`mean`):
 * - a path some team's tree has now is a match (`matched`): the inbox's own write, when its
 *   record was left half way, is finished (`written`);
 * - a centre under its area as near as CENTRE_MATCH (a draft written meanwhile, its file not
 *   compiled yet) is a match too;
 * - else its centre and the row of `topic_writes` first, then the file, created only where there
 *   is none (`create`), in the knowledge base of its team. A 409 or a failure leaves it
 *   `checked`, keeping its claim's time so that the runs take turns (as the checks do), and
 *   `no` for its map after WRITE_TRIES; a failure that is no 409 takes away the centre it wrote,
 *   of a file that is not there, unless another run's write of the path is open
 *   (docs/models/TopicChecks.tla, TopicDrafts.tla).
 * What came of it, `{ outcome, path, team, commit? }`.
 */
export async function writeDraft(env, row, {
  io = KB_IO, now = new Date(), mean = null, claimedAt,
} = {}) {
  const at = now.toISOString();
  const db = env.DB;
  const set = (state, outcome) => db.prepare(`UPDATE topic_candidates SET state = ?, outcome = ?,
      claimed_at = NULL WHERE map = ? AND cluster = ? AND state = 'writing' AND claimed_at = ?`)
    .bind(state, outcome, row.map, row.cluster, claimedAt).run();
  // Again later, its turn taken: a try more (`tried`), WRITE_TRIES at most.
  const again = (outcome, tried = true) => db.prepare(`UPDATE topic_candidates
      SET tries = tries + ?6,
        state = CASE WHEN tries + ?6 >= ?7 THEN 'no' ELSE 'checked' END,
        outcome = CASE WHEN ?6 = 1 THEN ?1 || ' (' || (tries + 1) || ' of ' || CAST(?7 AS INTEGER) || ')' ELSE ?1 END,
        claimed_at = CASE WHEN tries + ?6 >= ?7 THEN NULL ELSE ?5 END
      WHERE map = ?2 AND cluster = ?3 AND state = 'writing' AND claimed_at = ?4`)
    .bind(outcome, row.map, row.cluster, claimedAt, claimedAt, tried ? 1 : 0, WRITE_TRIES).run();
  const log = (outcome, more = {}) => console.log(JSON.stringify({
    route: 'topics', action: 'draft', path: row.path, team: row.team, map: row.map, outcome, ...more,
  }));
  const centre = unpack(row.centre);
  const keys = parse(row.threads, []);
  const counts = { centre, threads: keys.length, customers: row.customers };
  const file = await db.prepare('SELECT team, changed_by FROM areas WHERE id = ? ORDER BY team = ? DESC')
    .bind(row.path, row.team).first();
  if (file) {
    const mine = file.team === row.team && file.changed_by === BY && await db.prepare(`SELECT id
      FROM topic_writes WHERE team = ? AND path = ? AND action = 'draft' AND done_at IS NULL`)
      .bind(row.team, row.path).first();
    if (mine) {
      await db.prepare('UPDATE topic_writes SET done_at = ? WHERE id = ?').bind(at, mine.id).run();
      await set('written', 'written, recorded late');
      log('written late');
      return { outcome: 'written', path: row.path, team: row.team };
    }
    await centreStatement(db, row.path, counts, row.map, at).run();
    await set('matched', `path of ${file.team}`);
    log('matched', { by: 'path' });
    return { outcome: 'matched', path: row.path, team: file.team };
  }
  const { results: centres } = await db.prepare(`SELECT path, centre FROM topic_centres
    WHERE removed_at IS NULL AND path != ?1 AND substr(path, 1, length(?2) + 1) = ?2 || '/'`)
    .bind(row.path, row.area).all();
  const near = centre && (centres || []).find((c) => c.centre
    && centreSim(centre, unpack(c.centre), mean) >= CENTRE_MATCH);
  if (near) {
    await set('matched', `centre of ${near.path}`);
    log('matched', { by: 'centre', of: near.path });
    return { outcome: 'matched', path: near.path };
  }
  // First what a reconcile and stage 5 read, then the file. A path the cron is removing, or has
  // removed and not let go of yet (removeStaleDrafts), waits: its mark stays the removal's.
  const busy = await db.prepare('SELECT 1 FROM topic_centres WHERE path = ? AND removing IS NOT NULL')
    .bind(row.path).first();
  if (busy) {
    await again('busy: being removed', false);
    log('busy');
    return { outcome: 'busy', path: row.path, team: row.team };
  }
  await centreStatement(db, row.path, counts, row.map, at).run();
  // A part of a split says whose (`split`): what keeps the path's split open (src/topicsplit.js).
  const record = await db.prepare(`INSERT INTO topic_writes (team, path, action, map, at, split)
    VALUES (?, ?, 'draft', ?, ?, ?) RETURNING id`)
    .bind(row.team, row.path, row.map, at, row.kind === 'split' ? row.area : null).first();
  const repo = `kb-team-${row.team}`;
  const what = `Propose the topic ${row.name} under ${row.area}, found by the inbox in ${keys.length} threads of ${row.customers} customers`;
  let res;
  try {
    res = await io.write(env, repo, [{
      path: `${AREAS}/${row.path}.md`,
      content: (row.kind === 'split' ? partFile : draftFile)(row.name, row.what),
      create: true,
    }], {
      message: `${what}\n\nOpspile-Editor: the inbox`,
      by: BY,
      at,
      logEntry: `**Update**: ${what}`,
      // The inbox's own write under areas/, where agents write nothing.
      staff: true,
    });
  } catch (e) {
    res = { error: e.message };
  }
  if (res.commit) {
    await db.prepare('UPDATE topic_writes SET commit_id = ?, done_at = ? WHERE id = ?')
      .bind(res.commit, at, record.id).run();
    await set('written', `in ${repo}`);
    log('written', { commit: res.commit });
    return {
      outcome: 'written', path: row.path, team: row.team, commit: res.commit,
    };
  }
  await db.prepare('DELETE FROM topic_writes WHERE id = ? AND done_at IS NULL').bind(record.id).run();
  if (!res.conflict) {
    // No file of it: its centre would match the next map's cluster to nothing. A 409 is a file
    // there, and another open write of the path (a run that died after its push) may have one.
    await db.prepare(`DELETE FROM topic_centres WHERE path = ?1 AND removing IS NULL
      AND path NOT IN (SELECT id FROM areas) AND NOT EXISTS (SELECT 1 FROM topic_writes
        WHERE path = ?1 AND action = 'draft' AND done_at IS NULL)`).bind(row.path).run();
  }
  await again(res.conflict ? 'conflict' : `failed: ${res.error || 'unchanged'}`);
  log(res.conflict ? 'conflict' : 'failed', { error: res.error || res.conflict || 'unchanged' });
  return { outcome: res.conflict ? 'conflict' : 'failed', path: row.path, team: row.team };
}

/**
 * Cron: one draft of map `map` written (writeDraft), claimed so that no other write is under way
 * (a stale claim, CLAIM_MS old, is taken over) and only while the map has fewer than
 * DRAFTS_PER_MAP written or being written. The runs take turns: a write taken over first, then
 * the drafts never tried, then the one whose last failed write is oldest, each by how much of its
 * area it would cover (RANK): within DRAFTS_PER_MAP, the areas least covered get theirs first.
 */
export async function writeDrafts(env, map, { io = KB_IO, now = new Date() } = {}) {
  const at = now.toISOString();
  const stale = new Date(now.getTime() - CLAIM_MS).toISOString();
  const row = await env.DB.prepare(`SELECT * FROM topic_candidates WHERE map = ?1
      AND state IN ('checked', 'writing') AND (claimed_at IS NULL OR claimed_at < ?2)
    ORDER BY state = 'writing' DESC, claimed_at IS NOT NULL, claimed_at, ${RANK}
    LIMIT 1`).bind(map, stale).first();
  if (!row) {
    return { written: 0 };
  }
  const claim = await env.DB.prepare(`UPDATE topic_candidates SET state = 'writing', claimed_at = ?3
    WHERE map = ?1 AND cluster = ?2
      AND state IN ('checked', 'writing') AND (claimed_at IS NULL OR claimed_at < ?4)
      AND (SELECT COUNT(*) FROM topic_candidates c WHERE c.map = ?1 AND c.cluster != ?2
        AND c.state IN ('writing', 'written')) < ?5
      AND NOT EXISTS (SELECT 1 FROM topic_candidates c WHERE c.state = 'writing'
        AND c.claimed_at >= ?4)`)
    .bind(map, row.cluster, at, stale, DRAFTS_PER_MAP).run();
  if (!claim?.meta?.changes) {
    return { written: 0, waiting: true };
  }
  // The team whose knowledge base it goes to: Clef's (src/topicteams.js), the one most of its
  // threads are filed under (`team`) only its prior. No answer is none: it waits, a try more.
  const chosen = await teamFor(env, row, { io, now }).catch(() => null);
  if (!chosen) {
    await env.DB.prepare(`UPDATE topic_candidates SET tries = tries + 1,
        state = CASE WHEN tries + 1 >= ?4 THEN 'no' ELSE 'checked' END,
        outcome = 'no team: Clef did not answer (' || (tries + 1) || ' of ' || CAST(?4 AS INTEGER) || ')',
        claimed_at = CASE WHEN tries + 1 >= ?4 THEN NULL ELSE ?3 END
      WHERE map = ?1 AND cluster = ?2 AND state = 'writing' AND claimed_at = ?3`)
      .bind(map, row.cluster, at, WRITE_TRIES).run();
    console.log(JSON.stringify({
      route: 'topics', action: 'draft', path: row.path, map, outcome: 'no team',
    }));
    return { undecided: row.path };
  }
  const space = await env.DB.prepare('SELECT mean FROM topic_reconciles WHERE map = ?').bind(map).first();
  const res = await writeDraft(env, { ...row, team: chosen.team }, {
    io, now, mean: unpack(space?.mean), claimedAt: at,
  });
  return { [res.outcome]: res.path };
}

// ---- stale drafts -------------------------------------------------------------------------

/** SQL, `?1` a path: it is one draft file, the cron's, not changed by anyone since. */
const CRON_DRAFT = `EXISTS (SELECT 1 FROM areas a WHERE a.id = ?1 AND a.status = '${DRAFT}'
    AND a.changed_by = '${BY}') AND (SELECT COUNT(*) FROM areas a WHERE a.id = ?1) = 1`;

/**
 * Removes stale draft `path` of team `team`, file `file` (`was`: the mark a removal that died
 * left, to take over; null for a new one):
 * 1. the mark, in one statement: only while it is a draft of the cron's that no cluster matched
 *    for STALE_MAPS maps and nobody follows (FOLLOWED_TOPIC); from then on no follow of it is
 *    taken (src/follows.js FOLLOWABLE_TOPIC), whatever a compile stores;
 * 2. its row of `topic_writes`, then the file read: a draft of the cron's still, and the follow
 *    guard and the misses checked again;
 * 3. the file deleted from the blob it was read as; a 409 or a failure takes the mark away.
 * `{ outcome }`.
 */
export async function removeDraft(env, {
  path, team, file, was = null,
}, { io = KB_IO, now = new Date() } = {}) {
  const at = now.toISOString();
  const db = env.DB;
  const log = (outcome, more = {}) => console.log(JSON.stringify({
    route: 'topics', action: 'remove', path, team, outcome, ...more,
  }));
  const mark = await db.prepare(`UPDATE topic_centres SET removing = ?2
    WHERE path = ?1 AND removed_at IS NULL
      AND ((removing IS NULL AND missed >= ?3) OR removing = ?4)
      AND NOT ${FOLLOWED_TOPIC('?1')} AND ${CRON_DRAFT}`)
    .bind(path, at, STALE_MAPS, was).run();
  if (!mark?.meta?.changes) {
    return { outcome: 'kept' };
  }
  await db.prepare(`INSERT INTO topic_writes (team, path, action, at)
    SELECT ?1, ?2, 'remove', ?3 WHERE NOT EXISTS (SELECT 1 FROM topic_writes
      WHERE team = ?1 AND path = ?2 AND action = 'remove' AND done_at IS NULL)`)
    .bind(team, path, at).run();
  const unmark = async (outcome, more) => {
    await db.batch([
      db.prepare('UPDATE topic_centres SET removing = NULL WHERE path = ? AND removing = ?').bind(path, at),
      db.prepare(`DELETE FROM topic_writes WHERE team = ? AND path = ? AND action = 'remove'
        AND done_at IS NULL`).bind(team, path),
    ]);
    log(outcome, more);
    return { outcome };
  };
  const done = async (commit) => {
    await db.batch([
      db.prepare('UPDATE topic_centres SET removed_at = ? WHERE path = ? AND removing = ?').bind(at, path, at),
      db.prepare(`UPDATE topic_writes SET done_at = ?, commit_id = ? WHERE team = ? AND path = ?
        AND action = 'remove' AND done_at IS NULL`).bind(at, commit, team, path),
    ]);
    log('removed', { commit });
    return { outcome: 'removed', commit };
  };
  const repo = `kb-team-${team}`;
  let read;
  try {
    read = await io.read(env, repo, file);
  } catch (e) {
    read = { error: e.message };
  }
  if (read.error) {
    // A removal that died after its write: the file is gone, and the compile takes the row out.
    return /^no such file/.test(read.error) ? done(null) : unmark('unread', { error: read.error });
  }
  const now2 = parseArea(file, read.text);
  if (!now2 || now2.status !== DRAFT || now2.by !== BY) {
    return unmark('changed');
  }
  // The guard again, between the mark and the deletion: no follow has come in, and no map has
  // matched it since.
  const again = await db.prepare(`SELECT ${FOLLOWED_TOPIC('?1')} AS followed, missed
    FROM topic_centres WHERE path = ?1`).bind(path).first();
  if (!again || again.followed || Number(again.missed) < STALE_MAPS) {
    return unmark(again?.followed ? 'followed' : 'matched');
  }
  const what = `Remove the draft topic ${now2.name} (${path}): no cluster of it for ${STALE_MAPS} topic maps, and nobody follows it`;
  let res;
  try {
    res = await io.write(env, repo, [{ path: file, delete: true, base: read.hash }], {
      message: `${what}\n\nOpspile-Editor: the inbox`,
      by: BY,
      at,
      logEntry: `**Update**: ${what}`,
      staff: true,
    });
  } catch (e) {
    res = { error: e.message };
  }
  if (res.commit) {
    return done(res.commit);
  }
  return unmark(res.conflict ? 'conflict' : 'failed', { error: res.error || res.conflict || 'unchanged' });
}

/**
 * Cron: the stale drafts removed (removeDraft), REMOVALS_PER_RUN a run: the cron's drafts no
 * cluster matched for STALE_MAPS maps, and the removals a run left half way (a mark CLAIM_MS
 * old). A dismissed draft is kept: it is what stops the cluster being proposed again. A mark
 * whose file is gone from D1 is done; one whose draft somebody changed meanwhile is taken away.
 */
export async function removeStaleDrafts(env, { io = KB_IO, now = new Date() } = {}) {
  const stale = new Date(now.getTime() - CLAIM_MS).toISOString();
  await env.DB.batch([
    // Removed a day ago, and compiled out of `areas`: the path is free. Not at once: a compile
    // that read the file before its deletion may store it after (docs/models/TopicDrafts.tla).
    env.DB.prepare(`DELETE FROM topic_centres WHERE removed_at IS NOT NULL AND removed_at < ?
      AND path NOT IN (SELECT id FROM areas)`).bind(new Date(now.getTime() - REMOVED_MS).toISOString()),
    // Marks left half way whose file is not the cron's draft any more: unfollowable no longer.
    env.DB.prepare(`UPDATE topic_centres SET removing = NULL WHERE removing < ?1
      AND removed_at IS NULL AND path IN (SELECT id FROM areas) AND NOT EXISTS (SELECT 1
        FROM areas a WHERE a.id = topic_centres.path AND a.status = '${DRAFT}'
          AND a.changed_by = '${BY}')`).bind(stale),
    env.DB.prepare(`UPDATE topic_centres SET removed_at = ?2 WHERE removing < ?1
      AND removed_at IS NULL AND path NOT IN (SELECT id FROM areas)`).bind(stale, now.toISOString()),
  ]);
  const { results } = await env.DB.prepare(`SELECT c.path, c.removing, a.team, a.path AS file
    FROM topic_centres c JOIN areas a ON a.id = c.path
    WHERE c.removed_at IS NULL AND ((c.removing IS NULL AND c.missed >= ?1) OR c.removing < ?2)
      AND a.status = '${DRAFT}' AND a.changed_by = '${BY}'
    ORDER BY c.path LIMIT ?3`).bind(STALE_MAPS, stale, REMOVALS_PER_RUN).all();
  const out = {};
  for (const r of results || []) {
    // eslint-disable-next-line no-await-in-loop
    const res = await removeDraft(env, {
      path: r.path, team: r.team, file: r.file, was: r.removing,
    }, { io, now });
    out[res.outcome] = [...(out[res.outcome] || []), r.path];
  }
  return out;
}

// ---- the cron -----------------------------------------------------------------------------

/**
 * Cron, every run: the newest reconciled map's candidates named, checked and one written, and the
 * stale drafts removed. `{ map, named?, checked?, written?, removed }`.
 */
export async function proposeTopics(env, { io = KB_IO, now = new Date() } = {}) {
  if (!env.DB) {
    return { skipped: 'no database' };
  }
  const kb = io !== KB_IO || Boolean(env.ARTIFACTS);
  const map = await env.DB.prepare(`SELECT id FROM topic_maps WHERE reconciled_at IS NOT NULL
    ORDER BY built_at DESC, id DESC LIMIT 1`).first('id').catch(() => null);
  const out = { map: map || null };
  if (map && env.AI) {
    out.named = await nameCandidates(env, map, now);
    out.checked = await checkCandidates(env, map, now);
  }
  if (map && kb) {
    out.written = await writeDrafts(env, map, { io, now });
  }
  if (kb) {
    out.removed = await removeStaleDrafts(env, { io, now });
  }
  return out;
}

/**
 * The files the cron wrote or removed under areas/ (`topic_writes`), done since `since` (an ISO
 * time, or all): `[{ id, team, path, action, map, at, commit, done_at }]`, the oldest first. What
 * stage 5's review of each starts from.
 */
export async function cronWrites(env, since = '') {
  const { results } = await env.DB.prepare(`SELECT id, team, path, action, map, at,
      commit_id AS "commit", done_at FROM topic_writes WHERE done_at IS NOT NULL AND done_at >= ?
    ORDER BY done_at, id`).bind(since || '').all();
  return results || [];
}

/**
 * The SQL of the paths the cron wrote a draft of (`topic_writes`), each as it is now: the path it
 * wrote, or where a move took it in the same team's tree (`topic_moves`, a move on the Topics page
 * or in the editor, up to three moves on); `team`, `path` (now) and `at` (its first write's).
 * Whoever changed the file since, it is the inbox's find: what the page says it is, apart from
 * whose stale draft it is to remove (src/topicdrafts.js `CRON_DRAFT`, the file's `changed_by`).
 */
export const INBOX_WRITTEN = `WITH RECURSIVE written(team, path, at, hops) AS (
    SELECT team, path, MIN(done_at), 0 FROM topic_writes
      WHERE action = 'draft' AND done_at IS NOT NULL GROUP BY team, path
    UNION SELECT w.team, m.topic, w.at, w.hops + 1 FROM written w
      JOIN topic_moves m ON m.team = w.team AND m.old = w.path WHERE w.hops < 3)
  SELECT team, path, MIN(at) AS at FROM written GROUP BY team, path`;

/**
 * The cron's drafts' counts, for the Topics page: path → `{ threads, customers, at }` of the paths
 * the cron wrote a draft of (`INBOX_WRITTEN`: moved since, where it went), as the last map that
 * matched each counted them. No thread and no customer, only how many.
 */
export async function foundTopics(env) {
  const { results } = await env.DB.prepare(`WITH w AS (${INBOX_WRITTEN})
    SELECT w.team, w.path, w.at, c.threads, c.customers FROM w
      JOIN topic_centres c ON c.path = w.path`).all()
    .catch(() => ({ results: [] }));
  return new Map((results || []).map((r) => [`${r.team}\u0000${r.path}`, {
    threads: Number(r.threads) || 0, customers: Number(r.customers) || 0, at: r.at,
  }]));
}

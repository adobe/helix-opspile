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
 * The balance engine (docs/TOPIC-TAXONOMY.md, "Balance"; docs/STATE-MACHINES.md, "Topic balance";
 * docs/models/TopicBalance.tla): proposals that move each level of the tree toward OPTIMUM (12)
 * items of even size. A level is a parent and the confirmed items under it: the areas (under
 * nothing), an area's topics, a topic's parts (src/areas.js MAX_DEPTH).
 *
 * The formula. A level of `n` items, its parent's threads `N` (of the map's, of the last
 * SPLIT_WEEKS weeks, Clef's answers by path, as the splits count them):
 *
 *   target    t = N / OPTIMUM                    what each item would hold, twelve of them even
 *   pressure  P = (n - OPTIMUM) / (n + OPTIMUM)  in (-1, 1): 0 at twelve, ±1/3 at 24 or 6
 *   split     σ = log2(s / t) - LEAN · P         an item of `s` threads
 *   merge     μ = log2(t / s) + LEAN · P         two or more siblings, `s` the threads of them all
 *   cost      C = cv² + log2(max(n, 1) / OPTIMUM)²
 *
 * An item is split when σ ≥ SPLIT_AT, or when it is spread out (cohesion below SPLIT_COHESION,
 * src/topicsplit.js) and σ ≥ 0; siblings are merged when μ ≥ MERGE_AT and they are alike (Clef
 * puts ALIKE_SHARED of the smaller's threads in both, or their centres are ALIKE_NEAR). And every
 * proposal must lower the level's cost C: the spread of the sizes (cv, their coefficient of
 * variation) and how far the count is from twelve, in doublings, weigh the same, so a split
 * that makes the sizes more uneven than it brings the count nearer twelve is none. Each
 * proposal carries its level's evenness before and after it (`{ n, cv, gini, cost }`).
 *
 * Why so. Sizes are compared in doublings (log2), as the pressure is: an item twice the target is
 * as far off as one half of it. P is symmetric in the same way (n = 24 pushes toward merges as
 * hard as n = 6 pushes toward splits) and bounded, so a level of one item or of fifty is pushed
 * hard but not without end. LEAN says how many doublings of size the count is worth at most: at
 * 24 items a split needs an item 3.2 times the target (2^(1 + 2/3)), at twelve twice, at six
 * 1.26 times; a merge at twelve needs the siblings together at half the target or less, at 24 at
 * 0.8 of it, at 36 at the target. The more items, the harder it pushes toward merges; the
 * fewer, toward splits.
 *
 * What it proposes, all proposals for review, none written by the cron (`topic_balance`):
 * - `merge`: two to MAX_MERGE small, alike siblings into the biggest of them, at any level (a
 *   person merges on the Topics page; there are no draft areas to merge into);
 * - `split`: a big or spread-out area into areas beside it, or a part into parts beside it, its
 *   parts from src/topicsplit.js `splitParts` (the split's own where it split the area). An area's
 *   would be draft areas, which Clef does not ask (no draft at the top of the tree); a part has no
 *   level under it. A topic is split into parts under it by today's split, whose thresholds the
 *   pressure moves (`leanOf`, src/topicsplit.js `splitReasons`): the more topics beside it, the
 *   bigger it must be to split;
 * - `split-area`: an area with FEW_TOPICS topics or fewer, broken up by its sub-topic clusters:
 *   the threads none of its topics has, split into parts that would be its topics.
 *
 * In D1 (`balanceMap`, in the split's job, after its batch): a row per proposal and map, its
 * `key` the same every map; `proposed` (what the prepared decisions' cron picks up) once the map
 * before proposed it too (MATCH, as a split's parts), while nobody dismissed it
 * (`topic_balance_dismissed`) and no split or merge of its paths is open (OPEN_SPLIT,
 * DISMISSED_SPLIT, `topic_merges`), all decided in the batch that writes it.
 */

import { CONFIRMED } from './areas.js';
import { ADMIN_TEAM } from './roles.js';
import { centreSim, jaccard, MATCH } from './topicdrafts.js';
import {
  centredUnit, cohesionOf, DISMISSED_SPLIT, meanOf, MIN_PART, MIN_PARTS, OPEN_MS, OPEN_SPLIT,
  recent, SPLIT_COHESION, SPLIT_SEEDS, splitParts,
} from './topicsplit.js';

/** The items a level holds at best: about as many as a reader takes in at a glance. */
export const OPTIMUM = 12;
/** How many doublings of an item's size the pressure of its level's count is worth, at most. */
export const LEAN = 2;
/** An item is split when σ is this or more: twice the target, at twelve items. */
export const SPLIT_AT = 1;
/** Siblings are merged when μ is this or more: together at half the target, at twelve items. */
export const MERGE_AT = 1;
/**
 * Two siblings are alike when Clef puts this share of the smaller's threads in the other too:
 * below the 0.7 of src/topicpage.js SHARED_MATCH, the duplicates it suggests merging whatever
 * their size, and near the 0.5 that every other pair of production's confirmed topics was below in
 * December 2026: a pair this tangled, both small, is one topic to who reads them.
 */
export const ALIKE_SHARED = 0.4;
/** ... once the smaller has this many threads, at least (src/topicpage.js SHARED_MIN). */
export const ALIKE_MIN = 5;
/**
 * ... or when their centres are this near (cosine, the map's mean taken away): below the 0.7 of
 * src/topicsplit.js APART, which no two clusters of an area of December's map were nearer than,
 * and below CENTRE_MATCH (0.8, one topic): what the map would rather keep as one.
 */
export const ALIKE_NEAR = 0.6;
/** The siblings one merge takes, at most. */
export const MAX_MERGE = 4;
/** An area with this many confirmed topics or fewer has too few: half of OPTIMUM. */
export const FEW_TOPICS = OPTIMUM / 2;
/** Kinds of proposal. */
export const MERGE = 'merge';
export const SPLIT = 'split';
export const SPLIT_AREA = 'split-area';
export const KINDS = [MERGE, SPLIT, SPLIT_AREA];

const round = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1000) / 1000 : x);

/** The pressure of a level of `n` items: below 0 toward splits, above toward merges. */
export const pressureOf = (n) => (n - OPTIMUM) / (n + OPTIMUM);

/**
 * What a split's thresholds are multiplied by among `n` siblings (src/topicsplit.js
 * `splitReasons`): 2^(LEAN · P), 1 at twelve, 0.43 at three, 1.59 at 24, 2 at 36.
 */
export const leanOf = (n) => 2 ** (LEAN * pressureOf(n));

/**
 * How even a level of items of `sizes` threads is: `{ n, cv, gini, cost }`, `cv` the coefficient
 * of variation of the sizes, `gini` their Gini coefficient, `cost` cv² + log2(max(n, 1) / 12)²,
 * which every proposal lowers.
 */
export function evenness(sizes) {
  const n = sizes.length;
  const sum = sizes.reduce((s, x) => s + x, 0);
  const mean = n ? sum / n : 0;
  let cv = 0;
  let gini = 0;
  if (n && mean) {
    cv = Math.sqrt(sizes.reduce((s, x) => s + (x - mean) ** 2, 0) / n) / mean;
    let d = 0;
    for (const a of sizes) {
      for (const b of sizes) {
        d += Math.abs(a - b);
      }
    }
    gini = d / (2 * n * n * mean);
  }
  const cost = cv ** 2 + Math.log2(Math.max(n, 1) / OPTIMUM) ** 2;
  return {
    n, cv: round(cv), gini: round(gini), cost: round(cost),
  };
}

/** σ of an item of `size` threads, `target` its level's, among `n` items. */
export const splitScore = ({ size, target, n }) => Math.log2(Math.max(size, 1) / target)
  - LEAN * pressureOf(n);

/** μ of siblings of `size` threads together, `target` their level's, among `n` items. */
export const mergeScore = ({ size, target, n }) => Math.log2(target / Math.max(size, 1))
  + LEAN * pressureOf(n);

/** The key of a proposal, the same every map: its kind and its paths. */
export function balanceKey(p) {
  return p.kind === MERGE ? `balance:${MERGE}:${[...p.paths].sort().join('+')}`
    : `balance:${p.kind}:${p.path}`;
}

/**
 * How alike two groups of siblings are (`{ idx: Set, centre }`, `idx` their threads): Clef's
 * (`shared`: the share of the smaller's threads in both, once it has ALIKE_MIN) or their centres'
 * (`centre`, `sim(a, b)`). `{ by, score }`, or null when neither is alike enough.
 */
export function alikeOf(a, b, sim) {
  const [small, big] = a.idx.size <= b.idx.size ? [a, b] : [b, a];
  if (small.idx.size >= ALIKE_MIN) {
    let both = 0;
    for (const i of small.idx) {
      both += big.idx.has(i) ? 1 : 0;
    }
    const score = both / small.idx.size;
    if (score >= ALIKE_SHARED) {
      return { by: 'shared', score: round(score) };
    }
  }
  const score = a.centre && b.centre ? sim(a.centre, b.centre) : null;
  return score !== null && score >= ALIKE_NEAR ? { by: 'centre', score: round(score) } : null;
}

/**
 * The proposals of one level: `items` `[{ path, idx, cohesion, centre }]` (its confirmed items,
 * `idx` their threads), `total` its parent's threads, `split` whether its items may be split
 * beside each other (areas and parts), `partsOf(item)` their parts (lists of thread indexes),
 * `centreOf(set)` the centre of threads, `sim` how near two centres are. `{ n, target, pressure,
 * before, after, proposals }`, `after` with every proposal of the level made; each proposal
 * `{ kind, path, paths, parts?, from?, into?, size, score, why, before, after }`.
 */
export function balanceLevel({
  items, total, split = false, partsOf = () => [], centreOf = () => null, sim = () => 0,
}) {
  const n = items.length;
  const target = total / OPTIMUM;
  const sizes = items.map((it) => it.idx.length);
  const before = evenness(sizes);
  const out = {
    n, target: round(target), pressure: round(pressureOf(n)), before, after: before, proposals: [],
  };
  if (!n || !target) {
    return out;
  }
  const replaced = new Map();
  if (split) {
    items.forEach((it, i) => {
      const score = splitScore({ size: sizes[i], target, n });
      const why = [];
      if (score >= SPLIT_AT) {
        why.push('size');
      }
      if (it.cohesion < SPLIT_COHESION && score >= 0) {
        why.push('spread');
      }
      if (!why.length || sizes[i] < MIN_PARTS * MIN_PART) {
        return;
      }
      const parts = partsOf(it);
      if (parts.length < MIN_PARTS) {
        return;
      }
      const after = evenness([...sizes.filter((_, j) => j !== i), ...parts.map((p) => p.length)]);
      if (after.cost < before.cost) {
        replaced.set(i, parts.map((p) => p.length));
        out.proposals.push({
          kind: SPLIT,
          path: it.path,
          paths: [it.path],
          parts,
          size: sizes[i],
          score: round(score),
          why,
          cohesion: round(it.cohesion),
          before,
          after,
        });
      }
    });
  }
  // Merges, greedily: the pair of groups with the highest μ that are alike and lower the cost,
  // until none; a group is two to MAX_MERGE siblings, none of them split.
  let groups = items.map((it, i) => ({
    members: [i], idx: new Set(it.idx), centre: it.centre, alike: null,
  })).filter((g) => !replaced.has(g.members[0]));
  const level = () => [
    ...groups.map((g) => g.idx.size),
    ...[...replaced.values()].flat(),
  ];
  for (;;) {
    const now = evenness(level());
    let best = null;
    for (let a = 0; a < groups.length; a += 1) {
      for (let b = a + 1; b < groups.length; b += 1) {
        const g = groups[a];
        const h = groups[b];
        if (g.members.length + h.members.length <= MAX_MERGE) {
          const union = new Set([...g.idx, ...h.idx]);
          const score = mergeScore({ size: union.size, target, n: now.n });
          const alike = score >= MERGE_AT ? alikeOf(g, h, sim) : null;
          if (alike) {
            const rest = groups.filter((_, j) => j !== a && j !== b).map((x) => x.idx.size);
            const after = evenness([...rest, union.size, ...[...replaced.values()].flat()]);
            if (after.cost < now.cost && (!best || score > best.score)) {
              best = {
                a, b, union, score, alike,
              };
            }
          }
        }
      }
    }
    if (!best) {
      break;
    }
    const g = groups[best.a];
    const h = groups[best.b];
    const weakest = [g.alike, h.alike, best.alike].filter(Boolean)
      .sort((x, y) => x.score - y.score)[0];
    const merged = {
      members: [...g.members, ...h.members],
      idx: best.union,
      centre: centreOf(best.union),
      alike: weakest,
    };
    groups = [...groups.filter((_, j) => j !== best.a && j !== best.b), merged];
  }
  for (const g of groups.filter((x) => x.members.length > 1)) {
    // Into the biggest of them (by path on a tie, as two maps would agree).
    const members = g.members.map((i) => items[i])
      .sort((x, y) => y.idx.length - x.idx.length || x.path.localeCompare(y.path));
    const [into, ...from] = members;
    const others = sizes.filter((_, j) => !g.members.includes(j));
    out.proposals.push({
      kind: MERGE,
      path: into.path,
      paths: members.map((m) => m.path).sort(),
      into: into.path,
      from: from.map((m) => m.path).sort(),
      size: g.idx.size,
      score: round(mergeScore({ size: g.idx.size, target, n })),
      why: [g.alike.by],
      alike: g.alike,
      before,
      after: evenness([...others, g.idx.size]),
    });
  }
  out.after = evenness(level());
  return out;
}

/**
 * The balance of a map, without D1:
 * - `threads`, `mean`, `members`, `now`, `seeds`: as src/topicsplit.js planSplits reads them;
 * - `rows`: the tree (`TOPIC_ROWS`: `{ id, parent, depth, status, enabled }`);
 * - `planned`: planSplits' plans, whose parts of an area are its split here too;
 * - `previous`: key → `{ parts }` (lists of thread keys, or null), the proposals of the map before,
 *   `common` the keys both maps have.
 * `{ levels: [{ level, depth, n, target, pressure, before, after }], proposals }`, each proposal
 * as balanceLevel's (`split-area`'s `level` the area, its `before` and `after` its topics'), with
 * `key`, `level`, `depth` (of the items it changes), `siblings`, `target`, `pressure`, `threads`,
 * `customers`, `parts` `[{ keys, customers }]`, and `again`: the map before proposed it too, a
 * split's every part at MATCH with one of the map before's.
 */
export function planBalance({
  threads, mean = null, members, rows, planned = [], previous = new Map(), common = null,
  now = new Date(), seeds = SPLIT_SEEDS,
}) {
  const keys = [...threads.keys()].filter((k) => threads.get(k).vector
    && recent(threads.get(k).last, now));
  const index = new Map(keys.map((k, i) => [k, i]));
  const raw = keys.map((k) => threads.get(k).vector);
  const orgs = keys.map((k) => threads.get(k).org || null);
  const X = [];
  const unit = (idx) => {
    for (const i of idx) {
      X[i] = X[i] || centredUnit(raw[i], mean);
    }
  };
  const idxOf = (path) => [...(members.get(path) || [])].map((k) => index.get(k))
    .filter((i) => i !== undefined).sort((a, b) => a - b);
  const centreOf = (idx) => (idx.size || idx.length ? meanOf([...idx].map((i) => raw[i])) : null);
  const sim = (a, b) => centreSim(a, b, mean);
  const live = (rows || []).filter((r) => (r.status || CONFIRMED) === CONFIRMED
    && Number(r.enabled) !== 0);
  const ids = new Set(live.map((r) => r.id));
  const under = new Map();
  for (const r of live) {
    const depth = Number(r.depth) || r.id.split('/').length;
    const parent = depth === 1 ? '' : r.parent;
    // Under confirmed items all the way up: what counts (src/topicpage.js treeRows).
    const counted = depth === 1 || (ids.has(parent)
      && (depth === 2 || ids.has(live.find((x) => x.id === parent)?.parent)));
    if (counted) {
      (under.get(parent) || under.set(parent, []).get(parent)).push({ id: r.id, depth });
    }
  }
  const plannedOf = new Map(planned.filter((p) => p.kind === 'topic' && p.k)
    .map((p) => [p.path, p.parts.map((part) => part.keys)]));
  const item = (id) => {
    const idx = idxOf(id);
    unit(idx);
    return {
      path: id, idx, cohesion: cohesionOf(X, idx), centre: centreOf(idx),
    };
  };
  const cut = (idx) => {
    unit(idx);
    return splitParts(X, idx, {
      orgs, raw, mean, seeds,
    }).parts.map((p) => p.members);
  };
  const partsOf = (it) => (plannedOf.has(it.path)
    ? plannedOf.get(it.path).map((list) => list.map((k) => index.get(k))
      .filter((i) => i !== undefined))
    : cut(it.idx));
  const customersOf = (idx) => new Set([...idx].map((i) => orgs[i]).filter(Boolean)).size;
  const again = (p) => {
    const before = previous.get(p.key);
    if (!before) {
      return false;
    }
    if (!p.parts) {
      return true;
    }
    const was = before.parts || [];
    return p.parts.every((part) => was.some((b) => jaccard(part.keys, b, common) >= MATCH));
  };
  const levels = [];
  const proposals = [];
  const add = (p, at) => {
    const parts = p.parts ? p.parts.map((list) => ({
      keys: list.map((i) => keys[i]), threads: list.length, customers: customersOf(list),
    })) : null;
    const idx = p.kind === MERGE ? new Set(p.paths.flatMap((x) => idxOf(x))) : null;
    const full = {
      ...p,
      ...(parts ? { parts } : {}),
      level: at.level,
      depth: at.depth,
      siblings: at.n,
      target: at.target,
      pressure: at.pressure,
      threads: p.size,
      customers: idx ? customersOf(idx) : customersOf(p.parts.flat()),
    };
    full.key = balanceKey(full);
    full.again = again(full);
    proposals.push(full);
  };
  const visit = (parent, depth) => {
    const children = (under.get(parent) || []).filter((c) => c.depth === depth);
    const items = children.map((c) => item(c.id));
    const total = parent ? idxOf(parent).length
      : new Set(items.flatMap((it) => it.idx)).size;
    const got = balanceLevel({
      items, total, split: depth !== 2, partsOf, centreOf, sim,
    });
    const at = {
      level: parent, depth, n: got.n, target: got.target, pressure: got.pressure,
    };
    let { after } = got;
    for (const p of got.proposals) {
      add(p, at);
    }
    if (depth === 2) {
      // Too few topics: the area's threads none of them has, broken up by their clusters.
      const area = parent;
      const had = new Set(items.flatMap((it) => it.idx));
      const rest = idxOf(area).filter((i) => !had.has(i));
      const target = total / OPTIMUM;
      const score = target ? splitScore({ size: rest.length, target, n: items.length }) : -1;
      if (items.length <= FEW_TOPICS && score >= SPLIT_AT && rest.length >= MIN_PARTS * MIN_PART) {
        const parts = cut(rest);
        const sizes = items.map((it) => it.idx.length);
        const grown = evenness([...sizes, ...parts.map((x) => x.length)]);
        if (parts.length >= MIN_PARTS && grown.cost < got.before.cost) {
          add({
            kind: SPLIT_AREA,
            path: area,
            paths: [area],
            parts,
            size: rest.length,
            score: round(score),
            why: ['few topics'],
            before: got.before,
            after: grown,
          }, { ...at, level: area });
          after = grown;
        }
      }
    }
    if (got.n || after !== got.after) {
      levels.push({ ...at, before: got.before, after });
    }
    if (depth < 3) {
      for (const c of children) {
        visit(c.id, depth + 1);
      }
    }
  };
  visit('', 1);
  return { levels, proposals };
}

// ---- in D1 --------------------------------------------------------------------------------

const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * SQL, bound `?1` the key, `?2` the proposal's paths (JSON), `?3` its kind, `?4` its `again`, `?5`
 * OPEN_MS ago, `?6` the map: the state of a proposal as the batch that writes it sees D1. `stale`
 * when a newer map balanced already (`topic_balance_runs`: its job ran first, or this one was
 * delivered again late); `no` when a person
 * dismissed it, or dismissed a split of its path (DISMISSED_SPLIT), or one of its paths is no
 * confirmed item any more (changed since the read); `waiting` while a split of one of its paths
 * is open (OPEN_SPLIT, of any map, this one's too), a draft is under one being split, or a merge
 * of one is not done (`topic_merges`); `once` when the map before did not propose it, else
 * `proposed`. `outcome` says why it is not.
 */
export const BALANCE_STATE = `SELECT CASE
    WHEN EXISTS (SELECT 1 FROM topic_balance_runs r WHERE r.map > ?6) THEN 'stale'
    WHEN EXISTS (SELECT 1 FROM topic_balance_dismissed d WHERE d.key = ?1) THEN 'no'
    WHEN ?3 != '${MERGE}' AND EXISTS (SELECT 1 FROM json_each(?2) j
      WHERE ${DISMISSED_SPLIT('j.value')}) THEN 'no'
    WHEN EXISTS (SELECT 1 FROM json_each(?2) j WHERE NOT EXISTS (SELECT 1 FROM areas a
      WHERE a.id = j.value AND a.enabled = 1 AND COALESCE(a.status, '${CONFIRMED}') = '${CONFIRMED}'))
      THEN 'no'
    WHEN EXISTS (SELECT 1 FROM json_each(?2) j WHERE ${OPEN_SPLIT('j.value', '-1', '?5')}
      OR EXISTS (SELECT 1 FROM topic_merges m WHERE m.done_at IS NULL
        AND (m.path = j.value OR m.into_path = j.value))
      OR (?3 != '${MERGE}' AND EXISTS (SELECT 1 FROM areas a WHERE a.parent = j.value
        AND a.status = 'draft'))) THEN 'waiting'
    WHEN ?4 = 0 THEN 'once'
    ELSE 'proposed' END AS state,
  CASE WHEN EXISTS (SELECT 1 FROM topic_balance_dismissed d WHERE d.key = ?1) THEN 'dismissed'
    WHEN ?3 != '${MERGE}' AND EXISTS (SELECT 1 FROM json_each(?2) j
      WHERE ${DISMISSED_SPLIT('j.value')}) THEN 'split dismissed'
    ELSE 'a path changed' END AS no`;

/**
 * What the balance of map `built` reads besides the split's: the proposals of the map before
 * (key → `{ parts }`).
 */
async function previousBalance(env, previousId) {
  if (!previousId) {
    return new Map();
  }
  const { results } = await env.DB.prepare('SELECT key, parts FROM topic_balance WHERE map = ?')
    .bind(previousId).all();
  return new Map((results || []).map((r) => [r.key, {
    parts: parse(r.parts, null)?.map((p) => p.keys || []) || null,
  }]));
}

/**
 * Cron, the split's hook (src/topicsplit.js splitMap, after its batch; src/topicrebuild.js passes
 * it): the balance of map `built` (planBalance), in one batch: the rows of the maps before the
 * previous one deleted, the map recorded as balanced (`topic_balance_runs`, proposals or none),
 * the older maps' `proposed` rows made `stale` (a map that proposes nothing leaves none of an
 * older map's to pick up), and a row of `topic_balance` per proposal, its state decided in the
 * batch (BALANCE_STATE), `INSERT OR IGNORE` by map and key, so a job run again changes nothing.
 * `{ levels, proposals, proposed, ms }`, or `{ error }`: a balance that failed writes nothing, and
 * the next map proposes again (its proposals `once`: a failure is never a no).
 */
export async function balanceMap(env, built, {
  threads, mean = null, members, rows, planned = [], previousId = null, common = null,
  now = new Date(), seeds = SPLIT_SEEDS,
}) {
  const started = Date.now();
  try {
    const previous = await previousBalance(env, previousId);
    const { levels, proposals } = planBalance({
      threads, mean, members, rows, planned, previous, common, now, seeds,
    });
    const db = env.DB;
    const at = now.toISOString();
    const since = new Date(now.getTime() - OPEN_MS).toISOString();
    const statements = [
      db.prepare('DELETE FROM topic_balance WHERE map < ?').bind(previousId ?? built.id),
      db.prepare('DELETE FROM topic_balance_runs WHERE map < ?').bind(previousId ?? built.id),
      db.prepare(`INSERT OR IGNORE INTO topic_balance_runs (map, at, proposals)
        VALUES (?, ?, ?)`).bind(built.id, at, proposals.length),
      db.prepare(`UPDATE topic_balance SET state = 'stale', outcome = 'a newer map balanced'
        WHERE map < ? AND state = 'proposed'`).bind(built.id),
    ];
    for (const p of proposals) {
      statements.push(db.prepare(`INSERT OR IGNORE INTO topic_balance (map, key, kind, level,
          depth, path, into_path, from_paths, parts, threads, customers, siblings, target,
          pressure, score, before, after, why, state, outcome, found_at)
        SELECT ?6, ?1, ?3, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20,
          ?21, s.state, CASE s.state WHEN 'no' THEN s.no
            WHEN 'stale' THEN 'a newer map balanced' WHEN 'waiting' THEN 'a split or a merge of it is open' ELSE NULL END, ?22
        FROM (${BALANCE_STATE}) s`).bind(
        p.key,
        JSON.stringify(p.paths),
        p.kind,
        p.again ? 1 : 0,
        since,
        built.id,
        p.level,
        p.depth,
        p.path,
        p.into || null,
        p.from ? JSON.stringify(p.from) : null,
        p.parts ? JSON.stringify(p.parts) : null,
        p.threads,
        p.customers,
        p.siblings,
        p.target,
        p.pressure,
        p.score,
        JSON.stringify(p.before),
        JSON.stringify(p.after),
        JSON.stringify(p.why),
        at,
      ));
    }
    await db.batch(statements);
    const report = {
      levels: levels.length,
      proposals: proposals.length,
      again: proposals.filter((p) => p.again).map((p) => p.key),
      ms: Date.now() - started,
    };
    console.log(JSON.stringify({
      route: 'topics', action: 'balance', map: built.id, ...report,
    }));
    return report;
  } catch (e) {
    console.log(JSON.stringify({
      route: 'topics', action: 'balance', map: built.id, error: e.message,
    }));
    return { error: e.message };
  }
}

/** Whether `key` is a balance proposal's key. */
export const isBalanceKey = (key) => typeof key === 'string' && key.length < 4000
  && KINDS.some((k) => key.startsWith(`balance:${k}:`));

/**
 * Proposal `key` dismissed by `by` (an email), for who may change the areas of `teams`, in one
 * batch: kept (`topic_balance_dismissed`), so that no map's batch proposes it again, and its rows
 * `no`, so that the prepared decisions' cron picks none of them up. A dismissal is for good and
 * for every team, so it takes changing the areas of every team with a file of one of its paths
 * (`path`, `into_path`, `from_paths`: a merge of two teams' topics takes both, as Merge into
 * does); a proposal whose paths no team has a file of any more, the admin team's. `{ ok, key }`,
 * or `{ error, status }`: 400 or 404 for no such proposal, 403 for teams that are not enough.
 */
export async function dismissBalance(env, key, by, teams, now = new Date()) {
  if (!isBalanceKey(key)) {
    return { error: 'no such proposal', status: 400 };
  }
  const row = await env.DB.prepare(`SELECT path, into_path, from_paths FROM topic_balance
    WHERE key = ? ORDER BY map DESC LIMIT 1`).bind(key).first();
  if (!row) {
    return { error: 'no such proposal', status: 404 };
  }
  const paths = [...new Set([row.path, row.into_path, ...parse(row.from_paths, [])]
    .filter(Boolean))];
  const { results: owners } = await env.DB.prepare(`SELECT DISTINCT team FROM areas
    WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(paths)).all();
  const need = (owners || []).length ? owners.map((o) => o.team) : [ADMIN_TEAM];
  const missing = need.filter((t) => !(teams || []).includes(t));
  if (missing.length) {
    return { error: `dismissing it takes changing ${missing.join(', ')}'s areas`, status: 403 };
  }
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO topic_balance_dismissed (key, by, at)
      VALUES (?, ?, ?)`).bind(key, by, now.toISOString()),
    env.DB.prepare(`UPDATE topic_balance SET state = 'no', outcome = 'dismissed'
      WHERE key = ? AND state != 'no'`).bind(key),
  ]);
  return { ok: true, key };
}

/**
 * The proposals of the newest map balanced (`topic_balance_runs`: none when it proposed nothing;
 * GET /api/topics/proposed `balance`), but the dismissed ones: counts and paths only, never
 * which threads. `[{ key, kind, level, depth, path, into?, from?, parts?: [{ threads, customers
 * }], threads, customers, siblings, target, pressure, score, before, after, why, state, waiting,
 * map, at }]`, `waiting` why one is not `proposed`.
 */
export async function balanceProposals(env) {
  const { results } = await env.DB.prepare(`SELECT b.* FROM topic_balance b
    WHERE b.map = (SELECT MAX(map) FROM topic_balance_runs) AND b.state NOT IN ('no', 'stale')
      AND NOT EXISTS (SELECT 1 FROM topic_balance_dismissed d WHERE d.key = b.key)
    ORDER BY b.depth, b.level, b.score DESC, b.key`).all().catch(() => ({ results: [] }));
  return (results || []).map((r) => {
    const parts = parse(r.parts, null);
    return {
      key: r.key,
      kind: r.kind,
      level: r.level,
      depth: Number(r.depth),
      path: r.path,
      ...(r.into_path ? { into: r.into_path, from: parse(r.from_paths, []) } : {}),
      ...(parts ? {
        parts: parts.map((p) => ({
          threads: (p.keys || []).length, customers: Number(p.customers) || 0,
        })),
      } : {}),
      threads: Number(r.threads) || 0,
      customers: Number(r.customers) || 0,
      siblings: Number(r.siblings) || 0,
      target: r.target,
      pressure: r.pressure,
      score: r.score,
      before: parse(r.before, null),
      after: parse(r.after, null),
      why: parse(r.why, []),
      state: r.state,
      waiting: ({ once: 'needs one more map', waiting: r.outcome || 'waiting' })[r.state] || null,
      map: r.map,
      at: r.found_at,
    };
  });
}

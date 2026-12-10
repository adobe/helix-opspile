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
 * Which of the experiments' metrics are worth keeping (docs/ARCHITECTURE.md, "Which metrics are
 * worth keeping"). A metric is worth its place in a plan when it can tell something the others
 * do not: a metric that moves with another in every experiment says nothing the other does not,
 * and one whose interval is wider than any effect worth finding says nothing at all.
 *
 * - **The same, by definition** (`duplicate`): its numerator, denominator, type and scale are
 *   another's.
 * - **The same, by the data** (`redundant`): what an experiment would estimate of the two moves
 *   together. Per unit (`unitCorrelation`): the correlation of the two metrics' estimated changes,
 *   by the delta method over the units of the comparison with the past (src/experimentpast.js),
 *   in the window, the arms' covariances added up; it is what the two would say of the same
 *   experiment, a correlation of their errors, not of their levels, so that two metrics that
 *   share most of their counts (the cost per reply and per accepted draft) come out near one. Per
 *   day (`dailyCorrelation`), for the metrics whose facts are not counted per unit but by day: the
 *   correlation of the two metrics' daily changes (the other arm's over the baseline's that day),
 *   over every running or ended experiment's days. Both are pooled over the experiments by
 *   Fisher's z, each weighted by its points less three. Two metrics whose |ρ| is at least REDUNDANT
 *   at the near end of its 95% interval (`leastOf`) measure the same, at least OVERLAPS they
 *   largely overlap; of every group that measures the same (A as B, B as C), one is kept, the one
 *   the plans lean on (primary first, then named), then the more sensitive, then the older.
 * - **Too noisy** (`noisy`): the smallest change it could find (`mdeOf`: 80% power, 95% both
 *   sided, the units' or the counts' standard error) in the median experiment is above the
 *   largest of what the plans that name it mean to find with it (a guardrail's margin, else the
 *   plan's smallest effect worth finding; NOISY where none says one).
 * - **Unused**: no plan names it. **Unknown**: nothing has measured it yet.
 *
 * Retired metrics (a version with `retired`, src/experimentplans.js `saveMetric`) are kept for the
 * plans that copied them and offered to no new one.
 */

import {
  checkMetric, FACTS, isDaily, isPast, LEVELS, metricValue, pastEstimates,
} from './experimentmetrics.js';

/** |ρ| at or above which two metrics measure the same; and the "largely" of it. */
export const REDUNDANT = 0.9;
export const OVERLAPS = 0.7;
/** The smallest findable change above which a metric is too noisy. */
export const NOISY = 0.5;
/** The fewest points a correlation is read from. */
export const MIN_POINTS = 10;
/** z at 97.5% and at 80%: a 95% two-sided test with 80% power. */
const Z_ALPHA = 1.959964;
const Z_POWER = 0.841621;

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) {
    return null;
  }
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Whether two metrics are one by definition. */
export const sameDefinition = (a, b) => a.num === b.num && a.den === b.den
  && (a.type || 'ratio') === (b.type || 'ratio') && (a.scale || 1) === (b.scale || 1);

/**
 * The smallest relative change a log standard error `se` can find, 80% power and 95% both sided,
 * the way it is sought: a fall for a metric whose lower is better (1 − e^(−kσ)), a rise for one
 * whose higher is (e^(kσ) − 1). The two differ much where σ is large: ±290% up is −75% down.
 */
export const mdeOf = (se, better = 'lower') => {
  if (!Number.isFinite(se) || !(se > 0)) {
    return null;
  }
  const k = (Z_ALPHA + Z_POWER) * se;
  return better === 'higher' ? Math.exp(k) - 1 : 1 - Math.exp(-k);
};

/** A 95% interval of a change (`{ lo, hi }`) back to its log's standard error, or null. */
export const seOf = (c) => (c && Number.isFinite(c.lo) && Number.isFinite(c.hi) && c.lo > -1
  ? (Math.log1p(c.hi) - Math.log1p(c.lo)) / (2 * Z_ALPHA) : null);

/**
 * Metrics the catalog could have, offered where they would find what the plans mean to
 * (`reviewMetrics`' `candidates`): ratios of the counts that come in thousands (turns, tool
 * calls) or of the units themselves, which the rare replies and accepted drafts are not.
 */
export const CANDIDATES = [
  {
    id: 'cost_per_turn', label: 'Cost per turn', num: 'bedrock_usd', den: 'turns', format: 'usd', better: 'lower', level: 'leading', description: 'Bedrock per turn the agents took: what a turn costs, whatever came of it.',
  },
  {
    id: 'cost_per_thread', label: 'Cost per thread', num: 'bedrock_usd', den: 'threads', format: 'usd', better: 'lower', level: 'guardrail', description: 'Bedrock per thread (or customer, or channel) of the arm: what a unit costs over the window.',
  },
  {
    id: 'turns_per_thread', label: 'Turns per thread', num: 'turns', den: 'threads', format: 'number', better: 'lower', level: 'leading', description: 'Turns the agents took per unit of the arm.',
  },
  {
    id: 'replies_per_thread', label: 'Replies per thread', num: 'replies', den: 'threads', format: 'number', better: 'higher', level: 'value', description: 'Replies (accepted drafts and agent posts) per unit of the arm.',
  },
  {
    id: 'calls_per_turn', label: 'Tool calls per turn', num: 'tool_calls', den: 'turns', format: 'number', better: 'lower', level: 'leading', description: 'Tool calls per turn the agents took.',
  },
];

/**
 * An arm's units' linearized values of a metric (`def`, `isPast`): each unit's contribution to the
 * log of the arm's ratio of sums (its numerator less the ratio times its denominator, over the
 * arm's numerator), in the window (`count(u, fact)`, a unit's count of a fact there). Null where
 * the arm's ratio is not positive.
 */
function linearized(def, us, count) {
  const ys = us.map((u) => count(u, FACTS[def.num].past));
  const ns = us.map((u) => count(u, FACTS[def.den].past));
  const Y = sum(ys);
  const N = sum(ns);
  if (!(Y > 0) || !(N > 0)) {
    return null;
  }
  const r = Y / N;
  return ys.map((y, i) => (us.length * (y - r * ns[i])) / Y);
}

/** The covariance of two arrays of one length, over n − 1; zero below two. */
function covariance(a, b) {
  const n = a.length;
  if (n < 2) {
    return 0;
  }
  const ma = sum(a) / n;
  const mb = sum(b) / n;
  return sum(a.map((x, i) => (x - ma) * (b[i] - mb))) / (n - 1);
}

/**
 * What the units of one experiment (`arms`: `{ [arm]: vectors }`, `pos` their counts' index, as
 * src/cogs/report.js `pastUnits` and `pastPos` give them) say of metrics `a` and `b` (`isPast`):
 * the variance of each one's estimated change (the other arm's log ratio over the baseline's, the
 * delta method, each unit a draw of its arm), their covariance, and so their correlation:
 * `{ rho, seA, seB, n }`, `n` the units. Null where an arm has too few units or no ratio.
 */
export function unitCorrelation(a, b, arms, pos) {
  const count = (u, k) => (k === 'units' ? 1 : u[pos(k, 1)] || 0);
  let va = 0;
  let vb = 0;
  let cab = 0;
  let n = 0;
  for (const all of Object.values(arms || {})) {
    // The arm's units in the window: with any count there.
    const us = all.filter((u) => Object.values(FACTS).some((f) => f.past && f.past !== 'units'
      && count(u, f.past) > 0));
    if (us.length < 2) {
      return null;
    }
    const la = linearized(a, us, count);
    const lb = linearized(b, us, count);
    if (!la || !lb) {
      return null;
    }
    va += covariance(la, la) / us.length;
    vb += covariance(lb, lb) / us.length;
    cab += covariance(la, lb) / us.length;
    n += us.length;
  }
  if (!(va > 0) || !(vb > 0)) {
    return null;
  }
  return {
    rho: Math.max(-1, Math.min(1, cab / Math.sqrt(va * vb))),
    seA: Math.sqrt(va),
    seB: Math.sqrt(vb),
    n,
  };
}

/** Pearson's correlation of two arrays of one length, or null. */
function pearson(a, b) {
  const v = covariance(a, a) * covariance(b, b);
  return v > 0 ? covariance(a, b) / Math.sqrt(v) : null;
}

/**
 * The daily changes of metric `def` in one experiment: per day both arms have its value, the log
 * of the other arm's over the baseline's (`days`: `Map(day → { [arm]: facts })`).
 * `{ [day]: change }`.
 */
export function dailyChanges(def, days, base, other) {
  const out = {};
  for (const [day, arms] of days) {
    const t = metricValue(def, arms[other]);
    const c = metricValue(def, arms[base]);
    if (t?.value > 0 && c?.value > 0) {
      out[day] = Math.log(t.value / c.value);
    }
  }
  return out;
}

/**
 * The correlation of the daily changes of `a` and `b` (`dailyChanges` of each, by experiment) over
 * the days both have: `{ rho, n }`, or null under MIN_POINTS days.
 */
export function dailyCorrelation(changesA, changesB) {
  const xs = [];
  const ys = [];
  for (const [x, byDay] of Object.entries(changesA)) {
    for (const [day, v] of Object.entries(byDay)) {
      const w = changesB[x]?.[day];
      if (Number.isFinite(w)) {
        xs.push(v);
        ys.push(w);
      }
    }
  }
  const rho = xs.length >= MIN_POINTS ? pearson(xs, ys) : null;
  return rho === null ? null : { rho, n: xs.length };
}

/**
 * The end of a correlation's 95% interval nearest no correlation, as a size (`|ρ|`, Fisher's z,
 * `n` its points): what the data say at least of how much two metrics overlap. 0 where its
 * interval takes in none.
 */
export function leastOf(rho, n) {
  if (!Number.isFinite(rho) || !(n > 3)) {
    return 0;
  }
  const z = Math.atanh(Math.min(0.999999, Math.abs(rho))) - Z_ALPHA / Math.sqrt(n - 3);
  return z > 0 ? Math.tanh(z) : 0;
}

/** Correlations (`{ rho, n }`) pooled by Fisher's z, each weighted by n − 3: `{ rho, n, of }`. */
export function pooled(rs) {
  const ok = rs.filter((r) => r && Number.isFinite(r.rho) && r.n > 3);
  if (!ok.length) {
    return null;
  }
  const w = ok.map((r) => r.n - 3);
  const z = ok.map((r) => Math.atanh(Math.max(-0.999999, Math.min(0.999999, r.rho))));
  return {
    rho: Math.tanh(sum(z.map((v, i) => v * w[i])) / sum(w)),
    n: sum(ok.map((r) => r.n)),
    of: ok.length,
  };
}

/**
 * Every metric of the catalog (`metrics`, its latest versions), reviewed: from the experiments'
 * units (`units`: `{ [experiment]: { arms, base, other } }`, `pos` their counts' index), their days
 * (`days`: `{ [experiment]: { days, base, other } }`, facts per arm), their scorecards' intervals
 * from the counts (`counts`: `{ [experiment]: { [metric]: change } }`, for the metrics the units do
 * not have), and the plans (`plans`: the latest of each, with `status` and `mde`). Per metric:
 * `status` (`duplicate`, `redundant`, `noisy`, `unused`, `unknown`, `useful`, `retired`), `keep`
 * (the one to keep in its place: one for every group that measures the same, through one another
 * too), `via` (its own closest link into that group: the one kept, or one that measures what it
 * does), `with` (the others it overlaps, `{ id, rho, least, n, of,
 * source, same }`, `least` at least OVERLAPS, the most first), `mde` (`{ median, by:
 * { [experiment]: mde }, source }`), `uses` (`{ primary, named, open }`: plans naming it as
 * primary, at all, and those not ended). And the `pairs`, every pair's correlation where there
 * is one, for the matrix. `pairOf(a, b)`, where given, is a pair's correlation instead (a test's).
 */
export function reviewMetrics({
  metrics, units = {}, pos, days = {}, counts = {}, plans = [], pairOf = null, share = {},
  candidates = CANDIDATES,
}) {
  const catalog = Object.values(metrics).sort((a, b) => a.id.localeCompare(b.id));
  // The candidates the catalog has not: reviewed beside it, never kept over one of it.
  const offered = candidates.map((c) => ({ ...checkMetric(c), candidate: true }))
    .filter((c) => !c.error && !catalog.some((m) => m.id === c.id || sameDefinition(m, c)));
  const list = [...catalog, ...offered];
  const live = list.filter((m) => !m.retired);
  const byId = Object.fromEntries(list.map((m) => [m.id, m]));
  const uses = Object.fromEntries(list.map((m) => [m.id, { primary: 0, named: 0, open: 0 }]));
  const named = (p) => new Set([p.primary, ...(p.secondary || []),
    ...(p.guardrails || []).map((g) => g.metric)]);
  for (const p of plans) {
    for (const id of named(p)) {
      if (uses[id]) {
        uses[id].named += 1;
        uses[id].primary += id === p.primary ? 1 : 0;
        uses[id].open += p.status === 'ended' || p.status === 'off' ? 0 : 1;
      }
    }
  }
  // Each metric's daily changes, by experiment.
  const changes = Object.fromEntries(live.filter(isDaily).map((m) => [m.id,
    Object.fromEntries(Object.entries(days).map(([x, d]) => [x,
      dailyChanges(m, d.days, d.base, d.other)]))]));
  // The smallest change each could find, by experiment: from its units where they are counted
  // (CUPED's interval, else the window's per unit), else from the counts; at the window's end
  // (`by`: a running experiment's standard error shrunk by the square root of the share of its
  // window it has had, `share`, as its data grow with its days) and so far (`now`).
  const mde = Object.fromEntries(live.map((m) => {
    const by = {};
    const now = {};
    let source = null;
    const put = (x, se) => {
      const f = Math.sqrt(Math.min(1, Math.max(0, share[x] ?? 1)));
      by[x] = mdeOf(se * f, m.better);
      now[x] = mdeOf(se, m.better);
    };
    for (const [x, u] of Object.entries(units)) {
      const e = isPast(m) ? pastEstimates(m, u.arms, pos, u.base, u.other) : null;
      const se = seOf(e?.adjusted || e?.within);
      if (se) {
        put(x, se);
        source = 'units';
      }
    }
    for (const [x, c] of Object.entries(counts)) {
      const se = x in by ? null : seOf(c[m.id]);
      if (se) {
        put(x, se);
        source = source || 'counts';
      }
    }
    const values = Object.values(by).filter(Number.isFinite);
    return [m.id, {
      median: median(values), now: median(Object.values(now).filter(Number.isFinite)), by, source,
    }];
  }));
  // Every pair's correlation: per unit where both are counted per unit, else per day.
  const pairs = [];
  live.forEach((a, i) => live.slice(i + 1).forEach((b) => {
    let r = pairOf ? pairOf(a.id, b.id) : null;
    let source = r?.source || null;
    if (!r && isPast(a) && isPast(b)) {
      r = pooled(Object.values(units).map((u) => unitCorrelation(a, b, u.arms, pos)));
      source = 'units';
    }
    if (!r && changes[a.id] && changes[b.id]) {
      const d = dailyCorrelation(changes[a.id], changes[b.id]);
      r = d && { ...d, of: Object.keys(days).length };
      source = 'days';
    }
    pairs.push({
      a: a.id, b: b.id, same: sameDefinition(a, b), ...(r ? { ...r, source } : {}),
    });
  }));
  // Which of a pair to keep: the one the plans lean on, then the more sensitive, then the older.
  // Of two that measure the same: the catalog's, then the one nearer the outcome (LEVELS), then
  // the one the plans lean on, then the more sensitive.
  const nearer = (id) => -Math.max(0, LEVELS.indexOf(byId[id].level || 'leading'));
  const weight = (id) => [byId[id].candidate ? 0 : 1, nearer(id), uses[id].primary,
    uses[id].named, -(mde[id].median ?? Infinity)];
  const before = (a, b) => {
    const [x, y] = [weight(a.id), weight(b.id)];
    for (let k = 0; k < x.length; k += 1) {
      if (x[k] !== y[k]) {
        return x[k] > y[k];
      }
    }
    return String(a.at || '') <= String(b.at || '');
  };
  const linksOf = (id) => pairs.filter((p) => p.a === id || p.b === id).map((p) => ({
    id: p.a === id ? p.b : p.a,
    rho: p.rho ?? null,
    n: p.n ?? 0,
    of: p.of ?? 0,
    source: p.source || null,
    same: p.same,
    least: leastOf(p.rho, p.n),
  }));
  // By what the data say at least: a few days of one experiment that happen to move together
  // are no reason to drop either.
  // Every metric's links to the catalog's only: a candidate is what the catalog could have, so
  // no metric of it is dropped for one, nor a candidate for another.
  const inCatalog = (id) => !byId[id]?.candidate;
  const links = Object.fromEntries(live.map((m) => [m.id, linksOf(m.id)
    .filter((p) => inCatalog(p.id) && (p.same || p.least >= OVERLAPS))
    .sort((p, q) => Number(q.same) - Number(p.same) || q.least - p.least)]));
  const measuresSame = (p) => p.same || p.least >= REDUNDANT;
  // The groups of the catalog's metrics that measure the same (through one another too), each
  // with the one to keep: so that no metric is kept for one and dropped for another. A candidate
  // keeps the closest of the catalog's it measures the same as.
  const keeper = {};
  for (const m of live.filter((x) => x.candidate)) {
    keeper[m.id] = links[m.id].find(measuresSame)?.id || m.id;
  }
  for (const m of live.filter((x) => !x.candidate)) {
    if (!(m.id in keeper)) {
      const group = [m.id];
      for (let i = 0; i < group.length; i += 1) {
        for (const p of links[group[i]].filter(measuresSame)) {
          if (!group.includes(p.id)) {
            group.push(p.id);
          }
        }
      }
      const best = group.map((id) => byId[id])
        .reduce((k, x) => (before(x, k) && !before(k, x) ? x : k));
      for (const id of group) {
        keeper[id] = best.id;
      }
    }
  }
  const out = {};
  for (const m of list) {
    const close = m.retired ? linksOf(m.id).filter((p) => p.same) : links[m.id];
    const keep = m.retired || keeper[m.id] === m.id ? null : keeper[m.id];
    // Its own link into its group: to the one to keep where it has one, else its closest.
    const via = keep ? close.find((p) => p.id === keep && measuresSame(p))
      || close.find((p) => measuresSame(p) && keeper[p.id] === keep) : null;
    // Too noisy for what it is to find: the largest of what the plans that name it mean to find
    // with it (as a guardrail its margin, else the plan's smallest effect), NOISY where none says.
    const asked = plans.filter((p) => named(p).has(m.id)).map((p) => {
      const guard = (p.guardrails || []).find((g) => g.metric === m.id);
      const judged = p.primary === m.id || (p.secondary || []).includes(m.id);
      return guard && !judged ? guard.margin : p.mde;
    }).filter((v) => v > 0);
    const noisy = mde[m.id]?.median > (asked.length ? Math.max(...asked) : NOISY);
    const measured = Number.isFinite(mde[m.id]?.median) || close.some((p) => !p.same);
    let status = 'useful';
    if (m.retired) {
      status = 'retired';
    } else if (via?.same) {
      status = 'duplicate';
    } else if (keep) {
      status = 'redundant';
    } else if (noisy) {
      status = 'noisy';
    } else if (!uses[m.id].named) {
      status = 'unused';
    } else if (!measured) {
      status = 'unknown';
    }
    out[m.id] = {
      status,
      level: m.level || 'leading',
      keep,
      via: via ? via.id : null,
      with: close,
      mde: mde[m.id] || { median: null, by: {}, source: null },
      uses: uses[m.id],
    };
  }
  // The candidates apart: what each would find, and what of the catalog it measures the same as.
  const target = median(plans.map((p) => p.mde).filter((v) => v > 0)) ?? NOISY;
  const ofCatalog = (id) => !byId[id]?.candidate;
  return {
    metrics: Object.fromEntries(Object.entries(out).filter(([id]) => ofCatalog(id))),
    pairs: pairs.filter((p) => ofCatalog(p.a) && ofCatalog(p.b)),
    candidates: offered.map((c) => {
      const def = { ...c };
      delete def.candidate;
      const r = out[c.id];
      // Against what the plans mean to find, the median of theirs.
      let status = 'useful';
      if (r.keep) {
        status = 'redundant';
      } else if (!Number.isFinite(r.mde.median)) {
        status = 'unknown';
      } else if (r.mde.median > target) {
        status = 'noisy';
      }
      return {
        ...def,
        status,
        target,
        keep: r.keep,
        via: r.via,
        with: r.with,
        mde: r.mde,
      };
    }).sort((a, b) => (a.mde.median ?? Infinity) - (b.mde.median ?? Infinity)),
  };
}

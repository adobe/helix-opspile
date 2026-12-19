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
 * Time to an event when many never get there yet (src/impact.js): a case not resolved so far is
 * not thrown away, nor counted as resolved now; it is open for as long as it has been
 * ("censored"). Each row is `{ a, t, e, x, c }`: a stretch of a subject's time, from `a` (hours,
 * 0 when left out) to `t`, whether the event happened at `t` (`e`) or the stretch ended without it,
 * its group then (`x`, 1 or 0) and its cluster (`c`, its customer: cases of one customer are not
 * independent). A subject whose group changes (a case worked with opspile from some time on) is
 * two rows, one in each group, so each of its hours counts in the group it was in then and none is
 * counted twice (the counting-process form; no hour of a case that is resolved before it changed
 * is credited to the group it would have changed to).
 *
 * - `kaplanMeier`: the share still waiting at each time, and from it the median (the time half
 *   got there, null while fewer than half did) and the share that got there within a time. Of one
 *   group's rows, a subject that joined it late counted only from then (Simon and Makuch, 1984).
 * - `hazardRatio`: how much sooner group 1 gets there than group 0, as the ratio of their paces
 *   (at any moment, how likely one still waiting is to get there next): 2 is twice as fast, 0.5
 *   half as fast. Cox's estimate of its one covariate (Breslow's ties), its 95% interval from the
 *   rows' score residuals summed by cluster (robust to customers with many cases, and to a case
 *   being two rows), so a few large customers do not make it look surer than it is.
 */

const Z = 1.959964;

const entry = (r) => r.a || 0;

/** The index of the last of `sorted` (ascending) at or below `v`, or -1. */
function lastAtOrBelow(sorted, v, key = (x) => x) {
  let lo = 0;
  let hi = sorted.length - 1;
  let k = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1; // eslint-disable-line no-bitwise
    if (key(sorted[mid]) <= v) {
      k = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return k;
}

/**
 * The distinct times at which an event happened, with what the risk set was then: the rows with
 * `a < τ ≤ t`, all of them (`n`) and group 1's (`n1`).
 */
function eventTimes(rows) {
  const byTime = new Map();
  for (const r of rows) {
    if (r.e) {
      const k = byTime.get(r.t) || byTime.set(r.t, { d: 0, d1: 0 }).get(r.t);
      k.d += 1;
      k.d1 += r.x ? 1 : 0;
    }
  }
  const exits = rows.map((r) => r.t).sort((p, q) => p - q);
  const enters = rows.map(entry).sort((p, q) => p - q);
  const exits1 = rows.filter((r) => r.x).map((r) => r.t).sort((p, q) => p - q);
  const enters1 = rows.filter((r) => r.x).map(entry).sort((p, q) => p - q);
  // Rows still there at τ (exit at or after it), less those not there yet (entered at or after).
  const atRisk = (ex, en, tau) => (ex.length - 1 - lastAtOrBelow(ex, tau - 1e-9))
    - (en.length - 1 - lastAtOrBelow(en, tau - 1e-9));
  return [...byTime].sort(([p], [q]) => p - q).map(([t, { d, d1 }]) => ({
    t, d, d1, n: atRisk(exits, enters, t), n1: atRisk(exits1, enters1, t),
  }));
}

/**
 * The Kaplan–Meier estimate of `rows`: `{ n, events, median, within(h), curve }`, `median` null
 * while it never fell to half, `within(h)` the share that got there by `h` hours. `n` counts the
 * subjects (`id`, else each row one).
 */
export function kaplanMeier(rows) {
  const times = eventTimes(rows.map((s) => ({ ...s, x: 0 })));
  let s = 1;
  const curve = times.filter((p) => p.n > 0).map(({ t, d, n }) => {
    s *= 1 - Math.min(d, n) / n;
    return { t, s };
  });
  const first = curve.find((p) => p.s <= 0.5 + 1e-12);
  const within = (h) => {
    let last = 1;
    for (const p of curve) {
      if (p.t > h) {
        break;
      }
      last = p.s;
    }
    return 1 - last;
  };
  const ids = rows.some((r) => r.id !== undefined)
    ? new Set(rows.map((r) => r.id)).size : rows.length;
  return {
    n: ids,
    events: rows.filter((r) => r.e).length,
    median: first ? first.t : null,
    within,
    curve,
  };
}

/**
 * Group 1's pace against group 0's (`hazardRatio`, above): `{ ratio, lo, hi, n: [n0, n1],
 * events: [e0, e1], clusters }`, or null where either group has fewer than `min` subjects (rows'
 * `id`s, else rows) or `minEvents` events, or there are fewer than `minClusters` clusters.
 */
export function hazardRatio(rows, { min = 10, minEvents = 5, minClusters = 5 } = {}) {
  const subjects = (x) => {
    const of = rows.filter((r) => Boolean(r.x) === x);
    return of.some((r) => r.id !== undefined) ? new Set(of.map((r) => r.id)).size : of.length;
  };
  const n1 = subjects(true);
  const n0 = subjects(false);
  const e1 = rows.filter((r) => r.x && r.e).length;
  const e0 = rows.filter((r) => !r.x && r.e).length;
  const clusters = new Set(rows.map((r) => r.c)).size;
  if (n0 < min || n1 < min || e0 < minEvents || e1 < minEvents || clusters < minClusters) {
    return null;
  }
  const times = eventTimes(rows);
  // Cox's partial likelihood of the one covariate (Breslow's ties), by Newton's method from the
  // log-rank's start: U(β) = Σ d1 − d·p(β), I(β) = Σ d·p(β)(1 − p(β)), p(β) = n1·e^β/(n0 + n1·e^β).
  const p = (k, beta) => {
    const w = times[k].n1 * Math.exp(beta);
    return w / (times[k].n - times[k].n1 + w);
  };
  const score = (beta) => {
    let U = 0;
    let I = 0;
    times.forEach(({ d, d1 }, k) => {
      const q = p(k, beta);
      U += d1 - d * q;
      I += d * q * (1 - q);
    });
    return { U, I };
  };
  let l = 0;
  for (let it = 0; it < 30; it += 1) {
    const { U, I } = score(l);
    if (!(I > 0)) {
      return null;
    }
    const step = Math.max(-2, Math.min(2, U / I));
    l += step;
    if (Math.abs(step) < 1e-9) {
      break;
    }
  }
  const { I } = score(l);
  if (!(I > 0) || !Number.isFinite(l)) {
    return null;
  }
  // The compensators' running sums at β̂: Σ d/S0 and Σ x̄·d/S0, S0 = n0 + n1·e^β̂.
  const A = [];
  const B = [];
  let sa = 0;
  let sb = 0;
  times.forEach(({ d, n, n1: m }, k) => {
    const S0 = n - m + m * Math.exp(l);
    sa += S0 > 0 ? d / S0 : 0;
    sb += S0 > 0 ? (p(k, l) * d) / S0 : 0;
    A.push(sa);
    B.push(sb);
  });
  const at = (arr, k) => (k >= 0 ? arr[k] : 0);
  // Each row's score residual at β̂, over the event times it was at risk for, then summed by
  // cluster (a subject's rows are in one).
  const byCluster = new Map();
  for (const r of rows) {
    const kt = lastAtOrBelow(times, r.t, (q) => q.t);
    const ka = lastAtOrBelow(times, entry(r), (q) => q.t);
    const x = r.x ? 1 : 0;
    const own = r.e && kt >= 0 && times[kt].t === r.t ? x - p(kt, l) : 0;
    const L = own - Math.exp(l * x) * (x * (at(A, kt) - at(A, ka)) - (at(B, kt) - at(B, ka)));
    byCluster.set(r.c, (byCluster.get(r.c) || 0) + L);
  }
  let Vr = 0;
  for (const v of byCluster.values()) {
    Vr += v * v;
  }
  const g = byCluster.size;
  Vr *= g > 1 ? g / (g - 1) : 1;
  const se = Math.sqrt(Vr) / I;
  return {
    ratio: Math.exp(l),
    lo: Math.exp(l - Z * se),
    hi: Math.exp(l + Z * se),
    n: [n0, n1],
    events: [e0, e1],
    clusters: g,
  };
}

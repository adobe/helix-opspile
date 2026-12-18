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
 * ("censored"). Each subject is `{ t, e, x, c }`: the time it was followed for (hours), whether
 * the event happened then (`e`) or it was still waiting (`!e`), its group (`x`, 1 or 0) and its
 * cluster (`c`, its customer: cases of one customer are not independent).
 *
 * - `kaplanMeier`: the share still waiting at each time, and from it the median (the time half
 *   got there, null while fewer than half did) and the share that got there within a time.
 * - `hazardRatio`: how much sooner group 1 gets there than group 0, as the ratio of their paces
 *   (at any moment, how likely one still waiting is to get there next): 2 is twice as fast, 0.5
 *   half as fast. The log-rank test's estimate (Peto's: ln HR ≈ U/V), its 95% interval from the
 *   subjects' score residuals summed by cluster (robust to customers with many cases), so a few
 *   large customers do not make it look surer than it is. Close to Cox's estimate where the
 *   ratio is within 0.5 to 2; further out it understates the ratio's distance from 1.
 */

const Z = 1.959964;

/** The distinct times at which an event happened, with what the risk set was then. */
function eventTimes(subjects) {
  const sorted = [...subjects].sort((a, b) => a.t - b.t);
  const out = [];
  let n = sorted.length;
  let n1 = sorted.reduce((s, r) => s + (r.x ? 1 : 0), 0);
  for (let i = 0; i < sorted.length;) {
    const { t } = sorted[i];
    let d = 0;
    let d1 = 0;
    let gone = 0;
    let gone1 = 0;
    for (; i < sorted.length && sorted[i].t === t; i += 1) {
      const r = sorted[i];
      if (r.e) {
        d += 1;
        d1 += r.x ? 1 : 0;
      }
      gone += 1;
      gone1 += r.x ? 1 : 0;
    }
    if (d) {
      out.push({
        t, d, d1, n, n1,
      });
    }
    n -= gone;
    n1 -= gone1;
  }
  return out;
}

/**
 * The Kaplan–Meier estimate of `subjects`: `{ n, events, median, within(h), curve }`, `median`
 * null while it never fell to half, `within(h)` the share that got there by `h` hours.
 */
export function kaplanMeier(subjects) {
  const times = eventTimes(subjects.map((s) => ({ ...s, x: 0 })));
  let s = 1;
  const curve = times.map(({ t, d, n }) => {
    s *= 1 - d / n;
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
  return {
    n: subjects.length,
    events: subjects.filter((r) => r.e).length,
    median: first ? first.t : null,
    within,
    curve,
  };
}

/**
 * Group 1's pace against group 0's (`hazardRatio`, above): `{ ratio, lo, hi, n: [n0, n1],
 * events: [e0, e1], clusters }`, or null where either group has fewer than `min` subjects or
 * `minEvents` events, or there are fewer than `minClusters` clusters.
 */
export function hazardRatio(subjects, { min = 10, minEvents = 5, minClusters = 5 } = {}) {
  const n1 = subjects.filter((r) => r.x).length;
  const n0 = subjects.length - n1;
  const e1 = subjects.filter((r) => r.x && r.e).length;
  const e0 = subjects.filter((r) => !r.x && r.e).length;
  const clusters = new Set(subjects.map((r) => r.c)).size;
  if (n0 < min || n1 < min || e0 < minEvents || e1 < minEvents || clusters < minClusters) {
    return null;
  }
  const times = eventTimes(subjects);
  let U = 0;
  let V = 0;
  // The running sums of the score residuals' compensators: Σ d/n and Σ x̄·d/n, by event time.
  const A = [];
  const B = [];
  let a = 0;
  let b = 0;
  for (const {
    d, d1, n, n1: m,
  } of times) {
    const p = m / n;
    U += d1 - d * p;
    if (n > 1) {
      V += (d * p * (1 - p) * (n - d)) / (n - 1);
    }
    a += d / n;
    b += (p * d) / n;
    A.push(a);
    B.push(b);
  }
  if (!(V > 0)) {
    return null;
  }
  // Each subject's score residual at β = 0, then summed by cluster.
  const byCluster = new Map();
  for (const r of subjects) {
    // The last event time at or before the subject's.
    let lo = 0;
    let hi = times.length - 1;
    let k = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1; // eslint-disable-line no-bitwise
      if (times[mid].t <= r.t) {
        k = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const x = r.x ? 1 : 0;
    const own = r.e && k >= 0 && times[k].t === r.t ? x - times[k].n1 / times[k].n : 0;
    const L = own - (k >= 0 ? x * A[k] - B[k] : 0);
    byCluster.set(r.c, (byCluster.get(r.c) || 0) + L);
  }
  let Vr = 0;
  for (const v of byCluster.values()) {
    Vr += v * v;
  }
  const g = byCluster.size;
  Vr *= g > 1 ? g / (g - 1) : 1;
  const l = U / V;
  const se = Math.sqrt(Vr) / V;
  return {
    ratio: Math.exp(l),
    lo: Math.exp(l - Z * se),
    hi: Math.exp(l + Z * se),
    n: [n0, n1],
    events: [e0, e1],
    clusters: g,
  };
}

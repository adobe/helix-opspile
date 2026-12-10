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
 * Experiments that run at once (docs/ARCHITECTURE.md, "Experiments that overlap"). Each splits
 * its units by a hash salted with its own id (src/experiments.js `assignedArm`), so two running
 * at once cross: every unit of both is in one of the four cells of a 2×2 (an arm of each). Two
 * questions about every such pair:
 *
 * - **Balance**: are the arms crossed as chance would cross them? The units in both, counted by
 *   cell, and Pearson's χ² test of independence (`balance`). A split that is not (the FNV-1a
 *   parity the `mixed` experiments avoid) makes one experiment's arms the other's, and each one's
 *   figure the sum of both.
 * - **Interaction**: does one's effect depend on the other's arm? The other's metric in each cell
 *   (its cost and tool rows carry every arm the agent is in, `#prompt=short#wrapup=none`; its
 *   drafts are in both by their thread), its effect within each arm of this one, and the ratio of
 *   the two (`interaction`), with the interval its counts give. Interactions are rare (Kohavi et
 *   al., "A/B interactions: a call to relax", Microsoft, 2023): the page flags one only where the
 *   interval, corrected for the number of pairs (Bonferroni), leaves out none.
 */

import { assignedArm, tagsOf, unitOf } from './experiments.js';
import { metricValue } from './experimentmetrics.js';
import { TOOL_CALLS, TOOL_ERRORS } from './agent/toolcount.js';
import { countDraft, noDrafts } from './cogs/report.js';
import { VOLUME } from './cogs/prices.js';

const DAY_MS = 86400000;
/** The Bedrock metrics that are the prompt, as the model reads it (src/cogs/report.js). */
const PROMPT = ['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cache_write_1h_tokens'];

/** The days two windows (`{ from, until }`) share: `{ from, until, days }`, or null. */
export function overlapOf(a, b) {
  const from = Math.max(Date.parse(a.from), Date.parse(b.from));
  const until = Math.min(Date.parse(a.until), Date.parse(b.until));
  if (!(until > from)) {
    return null;
  }
  return {
    from: new Date(from).toISOString(),
    until: new Date(until).toISOString(),
    days: (until - from) / DAY_MS,
  };
}

/** ln Γ(x), Lanczos' approximation (g = 7). */
function lnGamma(x) {
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7];
  if (x < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  }
  const y = x - 1;
  let a = c[0];
  const t = y + 7.5;
  for (let i = 1; i < 9; i += 1) {
    a += c[i] / (y + i);
  }
  return 0.5 * Math.log(2 * Math.PI) + (y + 0.5) * Math.log(t) - t + Math.log(a);
}

/** The regularized upper incomplete gamma Q(s, x): a series below s + 1, a continued fraction. */
function gammaQ(s, x) {
  if (x <= 0) {
    return 1;
  }
  const front = Math.exp(-x + s * Math.log(x) - lnGamma(s));
  if (x < s + 1) {
    let sum = 1 / s;
    let term = sum;
    for (let n = 1; n < 500; n += 1) {
      term *= x / (s + n);
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * 1e-15) {
        break;
      }
    }
    return Math.max(0, 1 - front * sum);
  }
  // Lentz's method.
  let b = x + 1 - s;
  let c = 1 / 1e-300;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 500; i += 1) {
    const an = -i * (i - s);
    b += 2;
    d = an * d + b;
    d = Math.abs(d) < 1e-300 ? 1e-300 : d;
    c = b + an / c;
    c = Math.abs(c) < 1e-300 ? 1e-300 : c;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 1e-15) {
      break;
    }
  }
  return Math.min(1, front * h);
}

/** The probability of a χ² of `df` degrees of freedom at least `x`. */
export const chiSquareP = (x, df) => gammaQ(df / 2, x / 2);

/** The probability of a normal variate at least |z| from 0, either side. */
export function normalP(z) {
  // Abramowitz and Stegun 7.1.26, |error| < 1.5e-7.
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741
    + t * (-1.453152027 + t * 1.061405429))));
  return Math.min(1, y * Math.exp(-x * x));
}

/**
 * How the units (`units`: `{ thread, org, channel_id }`, those with a message in both windows)
 * are crossed between `a`'s arms and `b`'s: `{ cells: { [armA]: { [armB]: n } }, n, chi2, df, p }`,
 * Pearson's χ² test of independence over the cells (`p` null where a margin is empty).
 */
export function balance(units, a, b) {
  const cells = Object.fromEntries(a.arms.map((x) => [x.id,
    Object.fromEntries(b.arms.map((y) => [y.id, 0]))]));
  let n = 0;
  for (const u of units) {
    const key = { name: u.thread, org: u.org, channel: u.channel_id };
    const ka = unitOf(a, key);
    const kb = unitOf(b, key);
    const x = ka && assignedArm(a, ka)?.id;
    const y = kb && assignedArm(b, kb)?.id;
    if (x && y) {
      cells[x][y] += 1;
      n += 1;
    }
  }
  const rows = a.arms.map((x) => Object.values(cells[x.id]).reduce((s, v) => s + v, 0));
  const cols = b.arms.map((y) => a.arms.reduce((s, x) => s + cells[x.id][y.id], 0));
  if (!n || rows.some((r) => !r) || cols.some((c) => !c)) {
    return {
      cells, n, chi2: null, df: null, p: null,
    };
  }
  let chi2 = 0;
  a.arms.forEach((x, i) => b.arms.forEach((y, j) => {
    const want = (rows[i] * cols[j]) / n;
    chi2 += (cells[x.id][y.id] - want) ** 2 / want;
  }));
  const df = (a.arms.length - 1) * (b.arms.length - 1);
  return {
    cells, n, chi2, df, p: chiSquareP(chi2, df),
  };
}

/** A cell's sums, as `experimentsOf`'s arms have them (src/cogs/report.js), for `armFacts`. */
const emptyCell = () => ({
  usd: 0,
  prompt: 0,
  promptUsd: 0,
  metrics: {},
  toolCalls: 0,
  toolErrors: 0,
  drafts: noDrafts(),
});

/** A cell's sums once its rows and drafts are in: its accepted drafts and replies too. */
function settledCell(c) {
  const accepted = c.drafts.sent + c.drafts.edited;
  return { ...c, accepted, replies: accepted + c.drafts.posts };
}

/**
 * The 2×2 of `a` and `b`: per cell (`[armA][armB]`) what its agents' model and tool calls cost and
 * counted (`rows`, priced, src/cogs/report.js `armRows`: a row in both arms carries both tags), and
 * its drafts (`drafts`: rows of `draft_events` with the thread's `channel`, by when the draft was
 * started or the post posted, `at`), those in the windows' overlap (`span`) only.
 */
export function crossCells(a, b, rows, drafts, span) {
  const cells = Object.fromEntries(a.arms.map((x) => [x.id,
    Object.fromEntries(b.arms.map((y) => [y.id, emptyCell()]))]));
  for (const r of rows) {
    const tags = tagsOf(r.detail);
    const x = tags.find((t) => t.experiment === a.id)?.arm;
    const y = tags.find((t) => t.experiment === b.id)?.arm;
    const c = x && y && cells[x]?.[y];
    if (c) {
      if (r.service === VOLUME) {
        c.toolCalls += r.metric === TOOL_CALLS ? r.quantity : 0;
        c.toolErrors += r.metric === TOOL_ERRORS ? r.quantity : 0;
      } else if (r.service === 'bedrock') {
        const m = c.metrics[r.metric] || (c.metrics[r.metric] = { quantity: 0, usd: 0 });
        m.quantity += r.quantity;
        m.usd += r.usd;
        c.usd += r.usd;
        if (PROMPT.includes(r.metric)) {
          c.prompt += r.quantity;
          c.promptUsd += r.usd;
        }
      }
    }
  }
  const { from } = span;
  const { until } = span;
  for (const r of drafts) {
    if (r.at >= from && r.at < until) {
      const key = { name: r.thread, org: r.org, channel: r.channel };
      const ka = unitOf(a, key);
      const kb = unitOf(b, key);
      const x = ka && assignedArm(a, ka)?.id;
      const y = kb && assignedArm(b, kb)?.id;
      if (x && y) {
        countDraft(cells[x][y].drafts, r);
      }
    }
  }
  return Object.fromEntries(Object.entries(cells).map(([x, by]) => [x,
    Object.fromEntries(Object.entries(by).map(([y, c]) => [y, settledCell(c)]))]));
}

/** The z of a two-sided interval at `level`, by bisection on `normalP`. */
export function zOf(level) {
  let lo = 0;
  let hi = 10;
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2;
    if (normalP(mid) > 1 - level) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) / 2;
}

/**
 * Whether `b`'s effect on its metric (`def`, src/experimentmetrics.js) depends on `a`'s arm: from
 * the cells' facts (`facts`: `{ [armA]: { [armB]: facts } }`), `b`'s change of `other` over `base`
 * within each of `a`'s arms (`within`), and the interaction, the ratio of `a`'s other arm's over
 * its baseline's: `{ within, change, lo, hi, p }`, its interval at `level` (0.95, or less for many
 * pairs). Null where a cell has no value.
 */
export function interaction(def, facts, a, b, level = 0.95) {
  const [a0, a1] = [a.default, a.arms.find((x) => x.id !== a.default)?.id];
  const [b0, b1] = [b.default, b.arms.find((x) => x.id !== b.default)?.id];
  const v = (x, y) => metricValue(def, facts?.[x]?.[y]);
  const cells = [[a0, b0], [a0, b1], [a1, b0], [a1, b1]].map(([x, y]) => v(x, y));
  if (cells.some((c) => !c || !(c.value > 0))) {
    return null;
  }
  const [c00, c01, c10, c11] = cells;
  const effect = (base, other) => {
    const l = Math.log(other.value / base.value);
    const s = base.v === null || other.v === null ? null : Math.sqrt(base.v + other.v);
    return {
      change: Math.exp(l) - 1,
      lo: s === null ? null : Math.exp(l - 1.959964 * s) - 1,
      hi: s === null ? null : Math.exp(l + 1.959964 * s) - 1,
    };
  };
  const l = Math.log((c11.value * c00.value) / (c10.value * c01.value));
  const vars = cells.map((c) => c.v);
  const s = vars.some((x) => x === null || !Number.isFinite(x)) ? null
    : Math.sqrt(vars.reduce((p, q) => p + q, 0));
  // z at the two-sided level asked for: Bonferroni over the pairs.
  const z = zOf(level);
  return {
    within: { [a0]: effect(c00, c01), [a1]: effect(c10, c11) },
    change: Math.exp(l) - 1,
    lo: s === null ? null : Math.exp(l - z * s) - 1,
    hi: s === null ? null : Math.exp(l + z * s) - 1,
    p: s === null || s === 0 ? null : normalP(l / s),
  };
}

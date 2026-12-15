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

import { logistic } from './mention-model.js';

/**
 * The follow model (docs/ARCHITECTURE.md, "What to follow, suggested"): the odds that someone
 * works on a product, a topic or a customer next month, from what their posts said before.
 * "Works on" is replying in a conversation that shows it, in the LABEL_DAYS after a cut; the
 * signals are from the FEATURE_DAYS before it (src/followsignals.js):
 *
 * - `replied`: the conversations about it they replied in;
 * - `channels`: the conversations about it in the channels they posted in;
 * - `meaning`: its share of the threads closest by meaning (CONTENT) to what they wrote, of
 *   threads they were not in: what is like their work, where they have not been yet;
 * - `peers`: its share of the follows of the colleagues they post with most (weighted by the
 *   conversations they shared);
 * - `team`: one of their teams follows it;
 * - `trend`: the conversations about it everywhere, in the last TREND_DAYS;
 * - and what it is: a topic, or a customer (a product is neither).
 *
 * It is a logistic regression with a ridge, fit once a day (src/followmodels.js) and kept as
 * plain JSON: weights, means and spreads, nothing of anyone. Before the first fit, PRIOR stands
 * in: roughly the order the suggestions had by hand (where you replied, then your channels).
 */

export const FEATURE_DAYS = 180;
export const LABEL_DAYS = 30;
export const TREND_DAYS = 30;

/** The inputs, in order; `why` says which a suggestion owes most to (`reasonOf`). */
export const FEATURES = ['replied', 'channels', 'meaning', 'peers', 'team', 'trend', 'area', 'org'];
/** What each input is called in a suggestion's `why` (ui/followsuggest.js says it). */
export const WHY = {
  replied: 'replied', channels: 'channels', meaning: 'similar', peers: 'peers', team: 'team', trend: 'trending',
};

/** A candidate's raw inputs, from its counts `c`, as `signalsOf` has them. */
export function inputsOf(kind, c = {}) {
  return [
    Math.log1p(c.replied || 0),
    Math.log1p(c.channels || 0),
    Math.min(1, Math.max(0, c.meaning || 0)),
    Math.min(1, Math.max(0, c.peers || 0)),
    c.team ? 1 : 0,
    Math.log1p(c.trend || 0),
    kind === 'area' ? 1 : 0,
    kind === 'org' ? 1 : 0,
  ];
}

/**
 * The model by hand, until the first fit: raw inputs (no standardizing), so the weights read as
 * they are. Replies first, then what is like your work and your colleagues' follows.
 */
export const PRIOR = {
  prior: true,
  w: [-3, 1.4, 0.6, 2, 1.5, 0.8, 0.25, 0, 0],
  mu: FEATURES.map(() => 0),
  sd: FEATURES.map(() => 1),
};

const DIGITS = 1e4;
const round = (v) => Math.round(v * DIGITS) / DIGITS;
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

/** The standardized inputs `[1, ...z]` of raw inputs `x` under `model`. */
const zOf = (model, x) => [1, ...x.map((v, j) => (v - model.mu[j]) / model.sd[j])];

/** What each input adds to the log-odds of `x` (the bias left out), by FEATURES. */
export function parts(model, x) {
  const z = zOf(model, x);
  return FEATURES.map((_, j) => model.w[j + 1] * z[j + 1]);
}

/** The odds `model` gives raw inputs `x`. */
export function oddsOf(model, x) {
  const z = zOf(model, x);
  return sigmoid(z.reduce((s, v, j) => s + v * model.w[j], 0));
}

/**
 * Which input says most for a candidate with counts `c` (WHY's word), past what an average
 * candidate gets: the largest positive part among the signals (not what it is). A candidate
 * with no signal but trending is `trending`.
 */
export function reasonOf(model, kind, c) {
  const x = inputsOf(kind, c);
  const p = parts(model, x);
  let best = null;
  FEATURES.slice(0, 6).forEach((f, j) => {
    if (x[j] > 0 && p[j] > 0 && (best === null || p[j] > p[best])) {
      best = j;
    }
  });
  if (best === null) {
    return (c.replied && 'replied') || (c.channels && 'channels') || 'trending';
  }
  return WHY[FEATURES[best]];
}

/**
 * The area under the ROC curve of odds `p` for labels `y` (0 or 1): how often a positive is ranked
 * over a negative. Null without both.
 */
export function auc(p, y) {
  const pos = [];
  const neg = [];
  p.forEach((v, i) => (y[i] ? pos : neg).push(v));
  if (!pos.length || !neg.length) {
    return null;
  }
  const all = [...pos.map((v) => [v, 1]), ...neg.map((v) => [v, 0])].sort((a, b) => a[0] - b[0]);
  // The positives' ranks, ties at their mean rank (Mann-Whitney).
  let sum = 0;
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j < all.length && all[j][0] === all[i][0]) {
      j += 1;
    }
    const mid = (i + 1 + j) / 2;
    for (let k = i; k < j; k += 1) {
      sum += all[k][1] ? mid : 0;
    }
    i = j;
  }
  return round((sum - (pos.length * (pos.length + 1)) / 2) / (pos.length * neg.length));
}

/** Means and spreads of raw inputs `xs`; an input that hardly varies keeps a spread of 1. */
function scaleOf(xs) {
  const n = xs.length;
  const mu = FEATURES.map((_, j) => xs.reduce((s, x) => s + x[j], 0) / n);
  const sd = FEATURES.map((_, j) => Math.sqrt(xs.reduce((s, x) => s + (x[j] - mu[j]) ** 2, 0) / n))
    .map((v) => (v < 1e-3 ? 1 : v));
  return { mu, sd };
}

/** Fits weights to `examples` (`{ x, y }`): `{ w, mu, sd }`. */
function fit(examples) {
  const { mu, sd } = scaleOf(examples.map((e) => e.x));
  const model = { mu, sd, w: [] };
  const w = logistic(examples.map((e) => zOf(model, e.x)), examples.map((e) => e.y));
  return { w, mu, sd };
}

/** Whether person `id` is held out to test a fit: one in five, the same ones every day. */
export const heldOut = (id) => {
  let h = 0;
  for (const ch of String(id)) {
    h = (h * 31 + ch.charCodeAt(0)) % 1000003;
  }
  return h % 5 === 0;
};

/** Examples a fit needs, of each label, before it is kept (else PRIOR stays). */
export const MIN_EXAMPLES = 20;

/**
 * The model of `examples` (`{ person, kind, x, y }`, x by `inputsOf`), as kept in D1: fit on the
 * people not held out and tested on those held out (`auc`, and the prior's on the same, so a fit
 * that does no better can be told), then fit again on everyone. Null with too few of a label.
 */
export function fitFollows(examples, { now = Date.now() } = {}) {
  const positives = examples.filter((e) => e.y).length;
  if (positives < MIN_EXAMPLES || examples.length - positives < MIN_EXAMPLES) {
    return null;
  }
  const train = examples.filter((e) => !heldOut(e.person));
  const test = examples.filter((e) => heldOut(e.person));
  let tested = null;
  if (train.some((e) => e.y) && train.some((e) => !e.y) && test.length) {
    const m = fit(train);
    tested = {
      auc: auc(test.map((e) => oddsOf(m, e.x)), test.map((e) => e.y)),
      prior: auc(test.map((e) => oddsOf(PRIOR, e.x)), test.map((e) => e.y)),
      examples: test.length,
    };
  }
  const m = fit(examples);
  return {
    at: new Date(now).toISOString(),
    features: FEATURES,
    examples: examples.length,
    positives,
    people: new Set(examples.map((e) => e.person)).size,
    tested,
    w: m.w.map(round),
    mu: m.mu.map(round),
    sd: m.sd.map(round),
  };
}

/** The model to use: `kept` when it is of these FEATURES, else PRIOR. */
export const usable = (kept) => (kept && Array.isArray(kept.w)
  && kept.w.length === FEATURES.length + 1 && String(kept.features) === String(FEATURES)
  ? kept : PRIOR);
